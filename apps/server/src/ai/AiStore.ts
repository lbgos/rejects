import {
  AiConnectionId,
  AiConnectionKind,
  AiJob,
  AiOwnModel,
  AiPreset,
  AiRevision,
  AiState,
  type AiUsedFor,
  ModelSelection,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as ServerConfig from "../config.ts";

/** Scheme, host and port, with the usual port filled in: `https://models.example:443`. */
const Server = Schema.String.check(Schema.isPattern(/^https?:\/\/[^/?#@\s]+:\d+$/));

/**
 * What provider settings can't hold about a connection. Address, name and key stay in the
 * settings and the secret store, so an older version finds every connection as it was. Whatever
 * was learned or said about one server names that server, and counts for no other.
 */
const StoredConnection = Schema.Struct({
  id: AiConnectionId,
  /** As the person added it. Missing for an instance that was there before. */
  kind: Schema.optionalKey(AiConnectionKind),
  managedBy: Schema.optionalKey(Schema.Literal("local_models")),
  /** The person's answer to "What does this server do?". */
  statement: Schema.optionalKey(Schema.Struct({ server: Server, ownHardware: Schema.Boolean })),
  /** The server whose name last led to a public address. It is Cloud whatever the statement says. */
  publicServer: Schema.optionalKey(Server),
  /** What the last change of server took away and the person has not given again. */
  missing: Schema.optionalKey(Schema.Array(Schema.Literals(["key", "statement"]))),
  /**
   * The jobs the engine found this server can do, and whether it takes chat completions. An own
   * server's record without `chat` may come from a probe that failed, so it counts as not asked.
   */
  offers: Schema.optionalKey(
    Schema.Struct({
      server: Server,
      jobs: Schema.Array(AiJob),
      chat: Schema.optionalKey(Schema.Boolean),
    }),
  ),
});
export type StoredConnection = typeof StoredConnection.Type;

const stored = {
  /** Exactly what the bots run on, so a start needs no model list. */
  selection: ModelSelection,
  /** Where the connection led when the person allowed `unattended`; missing for a plan. */
  unattendedServer: Schema.optionalKey(Server),
};
const StoredPreset = Schema.Struct({ ...AiPreset.fields, ...stored });
export type StoredPreset = typeof StoredPreset.Type;

const StoredOwnModel = Schema.Struct({ ...AiOwnModel.fields, ...stored });
export type StoredOwnModel = typeof StoredOwnModel.Type;

type Allowance = Pick<StoredPreset, "unattended" | "unattendedServer">;
/** What to store when the person allows it, or not, for the server a connection leads to now. */
export const allowance = (unattended: boolean, server: string | undefined): Allowance => ({
  unattended,
  ...(unattended && server !== undefined ? { unattendedServer: server } : {}),
});
/** It counts for the server it was said about, however the address was changed since. */
export const isUnattended = (entry: Allowance, server: string | undefined) =>
  entry.unattended && entry.unattendedServer === server;

const AiFile = Schema.StructWithRest(
  Schema.Struct({
    revision: AiRevision,
    connections: Schema.Array(StoredConnection),
    presets: Schema.Array(StoredPreset),
    ownModel: Schema.Array(StoredOwnModel),
    /** The bots there before presets were taken over; it happens once. */
    presetsImported: Schema.optionalKey(Schema.Boolean),
    /** What the last revision told of the connections, as a digest. */
    announced: Schema.optionalKey(Schema.String),
    /** Bots with a move ahead, and the model each still had when it was decided. */
    moving: Schema.optionalKey(Schema.Record(Schema.String, ModelSelection)),
    usedFor: AiState.fields.usedFor,
    speak: AiState.fields.speak,
    realtime: AiState.fields.realtime,
  }),
  // A newer version's fields survive a write by this one.
  [Schema.Record(Schema.String, Schema.Unknown)],
);
export type AiFile = typeof AiFile.Type;

const NOTHING_USED: AiUsedFor = {
  newBots: null,
  sorting: null,
  nightly: null,
  voice: null,
  private: null,
};
const EMPTY: AiFile = {
  revision: 0,
  connections: [],
  presets: [],
  ownModel: [],
  usedFor: NOTHING_USED,
  speak: null,
  realtime: null,
};

export class AiChangedElsewhereError extends Schema.TaggedError<AiChangedElsewhereError>()(
  "AiChangedElsewhereError",
  {},
) {
  override get message(): string {
    return "This was changed on another device. Look again, then save.";
  }
}

export class AiStoreUnreadableError extends Schema.TaggedError<AiStoreUnreadableError>()(
  "AiStoreUnreadableError",
  {},
) {
  override get message(): string {
    return "ai.json can't be read. Repair or remove it, then restart the server.";
  }
}

export class AiStoreWriteError extends Schema.TaggedError<AiStoreWriteError>()(
  "AiStoreWriteError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not save the AI settings.";
  }
}

export class AiStore extends Context.Service<
  AiStore,
  {
    /** An unreadable file reads as empty, so nothing in it counts as Local. */
    readonly file: Effect.Effect<AiFile>;
    /**
     * Runs one change at a time and saves the file it returns under the next revision. The same
     * file back means nothing changed. `basedOn` is the revision the person saw; null is for a
     * change the engine makes itself.
     */
    readonly change: <A, E, R>(
      basedOn: number | null,
      next: (file: AiFile) => Effect.Effect<readonly [A, AiFile], E, R>,
    ) => Effect.Effect<
      A,
      E | AiChangedElsewhereError | AiStoreUnreadableError | AiStoreWriteError,
      R
    >;
    /** Whether a save may be based on this revision: nobody changed anything since. */
    readonly accepts: (revision: number) => Effect.Effect<boolean>;
    /** Saves what the engine notes for itself, so the revision stays. */
    readonly note: <E, R>(
      next: (file: AiFile) => Effect.Effect<AiFile, E, R>,
    ) => Effect.Effect<void, E | AiStoreUnreadableError | AiStoreWriteError, R>;
    /**
     * Raises the revision for what the engine found out by itself, so that a hub reads again. An
     * open form is still based on what the person saw, so its save goes through.
     */
    readonly announce: <E, R>(
      next: (file: AiFile) => Effect.Effect<AiFile, E, R>,
    ) => Effect.Effect<void, E | AiStoreUnreadableError | AiStoreWriteError, R>;
  }
>()("t3/ai/AiStore") {}

const decodeFile = Schema.decodeUnknownEffect(Schema.fromJsonString(AiFile));
const encodeFile = Schema.encodeEffect(Schema.fromJsonString(AiFile));

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const filePath = path.join(config.stateDir, "ai.json");
  const changing = yield* Semaphore.make(1);

  let unreadable = false;
  let current = yield* fs.readFileString(filePath).pipe(
    Effect.flatMap(decodeFile),
    Effect.catch((cause) => {
      if (cause._tag === "PlatformError" && cause.reason._tag === "NotFound")
        return Effect.succeed(EMPTY);
      unreadable = true;
      return Effect.logWarning("ai.json is unreadable, so it is left alone.").pipe(
        Effect.as(EMPTY),
      );
    }),
  );

  /** The last revision somebody's change made. A restart forgets it, and then only the current one counts. */
  let acceptedFrom = current.revision;
  const accepts = (revision: number) => revision >= acceptedFrom && revision <= current.revision;

  const write = Effect.fn("AiStore.write")(
    function* (file: AiFile) {
      const contents = yield* encodeFile(file);
      yield* writeFileStringAtomically({ filePath, contents: `${contents}\n` });
      yield* fs.chmod(filePath, 0o600);
    },
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
    Effect.mapError((cause) => new AiStoreWriteError({ cause })),
  );

  return AiStore.of({
    file: Effect.sync(() => current),
    change: Effect.fn("AiStore.change")(
      function* (basedOn, next) {
        if (unreadable) return yield* new AiStoreUnreadableError();
        if (basedOn !== null && !accepts(basedOn)) return yield* new AiChangedElsewhereError();
        const [result, file] = yield* next(current);
        if (file === current) return result;
        const saved = { ...file, revision: current.revision + 1 };
        yield* write(saved);
        current = saved;
        acceptedFrom = saved.revision;
        return result;
      },
      Effect.uninterruptible,
      changing.withPermit,
    ),
    accepts: Effect.fn("AiStore.accepts")((revision) => Effect.sync(() => accepts(revision))),
    note: Effect.fn("AiStore.note")(
      function* (next) {
        if (unreadable) return yield* new AiStoreUnreadableError();
        const file = yield* next(current);
        if (file === current) return;
        yield* write(file);
        current = file;
      },
      Effect.uninterruptible,
      changing.withPermit,
    ),
    announce: Effect.fn("AiStore.announce")(
      function* (next) {
        if (unreadable) return yield* new AiStoreUnreadableError();
        const file = yield* next(current);
        if (file === current) return;
        const saved = { ...file, revision: current.revision + 1 };
        yield* write(saved);
        current = saved;
      },
      Effect.uninterruptible,
      changing.withPermit,
    ),
  });
});

export const layer = Layer.effect(AiStore, make);
