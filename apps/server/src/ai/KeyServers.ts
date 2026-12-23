// @effect-diagnostics nodeBuiltinImport:off - Effect's Crypto has no synchronous digest.
import * as NodeCrypto from "node:crypto";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";

const Table = Schema.Struct({
  /**
   * `import`: keys from before this check are still being tied to the addresses they have.
   * `strict`: the table was lost, so a key it does not know may be an old one that moved.
   */
  phase: Schema.Literals(["import", "normal", "strict"]),
  /** Per key digest, each server the key was entered for and when. */
  keys: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.String)),
});
type Table = typeof Table.Type;

/** Beside the keys, so restoring other files can't pair a key with another server. */
const SECRET = "ai-key-servers";

/** Which server each API key belongs to. Everything that sends a key asks here first. */
export const KeyServers = Context.Reference<{
  /**
   * Whether the key may go to this server. A key seen for the first time is tied to it: that is
   * a key from before this check, or one just typed into a file. An address that can't be read
   * has no server, and gets no key.
   */
  readonly allows: (key: string, server: string | undefined) => Effect.Effect<boolean>;
  /** The person entered the key for this server. `from` is a server it no longer belongs to. */
  readonly tie: (key: string, server: string, from?: string) => Effect.Effect<void>;
  readonly tiedAt: (key: string, server: string) => Effect.Effect<string | undefined>;
  /** Speaks when a key was entered for a server it was held back from until then. */
  readonly ties: Effect.Effect<PubSub.Subscription<void>, never, Scope.Scope>;
  /** Every key and address in the settings has been through `allows` once. */
  readonly imported: Effect.Effect<void>;
}>("t3/ai/KeyServers", {
  defaultValue: () => ({
    allows: (_key, server) => Effect.succeed(server !== undefined),
    tie: () => Effect.void,
    tiedAt: () => Effect.undefined,
    ties: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
    imported: Effect.void,
  }),
});

const decodeTable = Schema.decodeUnknownEffect(Schema.fromJsonString(Table));
const encodeTable = Schema.encodeEffect(Schema.fromJsonString(Table));
const digestOf = (key: string) => NodeCrypto.createHash("sha256").update(key).digest("base64url");

export const layer = Layer.effect(
  KeyServers,
  Effect.gen(function* () {
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const changing = yield* Semaphore.make(1);
    const ties = yield* Effect.acquireRelease(PubSub.unbounded<void>(), PubSub.shutdown);
    const warned = new Set<string>();
    let table = yield* secrets.get(SECRET).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.succeed<Table>({ phase: "import", keys: {} }),
          onSome: (bytes) => decodeTable(new TextDecoder().decode(bytes)),
        }),
      ),
      Effect.catch(() =>
        Effect.logError(
          "The record of which server each API key belongs to is unreadable, so no key is sent until it is entered again.",
        ).pipe(Effect.as<Table>({ phase: "strict", keys: {} })),
      ),
    );
    // Memory changes first, so a full disk loosens nothing while this server runs.
    const save = Effect.fnUntraced(function* (next: Table) {
      table = next;
      yield* encodeTable(next).pipe(
        Effect.flatMap((json) => secrets.set(SECRET, new TextEncoder().encode(json))),
        Effect.catch(() => Effect.logError("Could not save which server an API key belongs to.")),
      );
    });
    const tie = function* (key: string, server: string, from?: string) {
      const digest = digestOf(key);
      const now = DateTime.formatIso(yield* DateTime.now);
      const { [from ?? ""]: _left, ...servers } = table.keys[digest] ?? {};
      yield* save({ ...table, keys: { ...table.keys, [digest]: { ...servers, [server]: now } } });
    };
    return {
      allows: Effect.fn("KeyServers.allows")(function* (key: string, server: string | undefined) {
        const servers = table.keys[digestOf(key)];
        if (server !== undefined) {
          if (servers !== undefined && Object.hasOwn(servers, server)) return true;
          if (table.phase === "import" || (servers === undefined && table.phase === "normal")) {
            yield* Effect.gen(() => tie(key, server));
            return true;
          }
        }
        const refusal = `${digestOf(key)} ${server ?? ""}`;
        // A silenced read must not use up the one line, nor tell when it happened.
        if (!warned.has(refusal) && (yield* References.MinimumLogLevel) !== "None") {
          warned.add(refusal);
          yield* Effect.logWarning(
            "A key was entered for another address, so it is not sent. Enter it again for this one.",
            { server: server ?? "an address that can't be read" },
          );
        }
        return false;
      }, changing.withPermit),
      tie: Effect.fn("KeyServers.tie")(function* (key: string, server: string, from?: string) {
        const isNew = table.keys[digestOf(key)]?.[server] === undefined;
        yield* Effect.gen(() => tie(key, server, from));
        warned.delete(`${digestOf(key)} ${server}`);
        if (isNew) yield* PubSub.publish(ties, undefined);
      }, changing.withPermit),
      ties: PubSub.subscribe(ties),
      tiedAt: Effect.fn("KeyServers.tiedAt")(function* (key: string, server: string) {
        return yield* Effect.sync(() => table.keys[digestOf(key)]?.[server]);
      }),
      imported: changing.withPermit(
        Effect.suspend(() =>
          table.phase === "import" ? save({ ...table, phase: "normal" }) : Effect.void,
        ),
      ),
    };
  }),
);
