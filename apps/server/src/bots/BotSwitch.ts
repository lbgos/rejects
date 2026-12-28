import {
  BOTS_OFF_MESSAGE,
  type BotSwitchAnswer,
  type BotSwitchRequest,
  ThreadId,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as ServerConfig from "../config.ts";
import * as BotStore from "./BotStore.ts";

/** The reason a turn that Off stopped carries. */
export const BOTS_OFF_STOP_REASON = "Bots were turned off.";

export class BotsOffError extends Schema.TaggedError<BotsOffError>()("BotsOffError", {}) {
  override get message(): string {
    return BOTS_OFF_MESSAGE;
  }
}

export class StaleSwitchError extends Schema.TaggedError<StaleSwitchError>()(
  "StaleSwitchError",
  {},
) {
  override get message(): string {
    return "Another switch setting is already in force.";
  }
}

export class BotSwitchWriteError extends Schema.TaggedError<BotSwitchWriteError>()(
  "BotSwitchWriteError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not save the bots switch.";
  }
}

const SwitchFile = Schema.Struct({
  enabled: Schema.Boolean,
  revision: Schema.Int,
  changedAt: Schema.NullOr(Schema.String),
  /** This server's clock at the last On that followed an Off, in milliseconds. */
  onSince: Schema.NullOr(Schema.Number),
});
export type SwitchState = typeof SwitchFile.Type;

/** Something the user finished that a bot waits for. It names a saved secret, never its value. */
const KeptTask = Schema.Struct({
  /** Stable per request, so a task that is started again starts nothing new. */
  id: Schema.String,
  botThreadId: ThreadId,
  title: Schema.String,
  line: Schema.String,
  writes: Schema.Boolean,
  /** Nothing is left to do: the bot only tells the user. */
  ended: Schema.optionalKey(Schema.Boolean),
});
export type KeptTask = typeof KeptTask.Type;
const KeptTasks = Schema.Array(KeptTask);

const NEVER_TOLD: SwitchState = { enabled: true, revision: 0, changedAt: null, onSince: null };
const UNREADABLE: SwitchState = { ...NEVER_TOLD, enabled: false };
/** The hub waits 30 seconds for the answer. */
const ANSWER_WITHIN = "25 seconds";
const RETRY_STOP_AFTER = "5 seconds";
const PERMITS = Number.MAX_SAFE_INTEGER;

export interface BotSwitchShape {
  readonly enabled: Effect.Effect<boolean>;
  /** The last switch fully in force: an Off counts once everything has stopped. */
  readonly inForce: Effect.Effect<Omit<SwitchState, "onSince">>;
  /**
   * When bots were last switched back on, in epoch milliseconds, or null when they never were
   * off. Whatever fell due or arrived before it is not caught up.
   */
  readonly onSince: Effect.Effect<number | null>;
  readonly isBotThread: (id: ThreadId) => Effect.Effect<boolean>;
  /** Every bot's own chat. */
  readonly chats: Effect.Effect<ReadonlyArray<ThreadId>>;
  /** A bot's own chat that goes on by itself after a restart: bots are on and it is under its cap. */
  readonly resumesAfterRestart: (id: ThreadId) => Effect.Effect<boolean>;
  /** Runs a step that starts bot work, or refuses it. Switching off waits for the step to end. */
  readonly hold: <A, E, R>(start: Effect.Effect<A, E, R>) => Effect.Effect<A, E | BotsOffError, R>;
  /** `hold` for a step that may belong to a bot or not; asks only while bots are off. */
  readonly holdIf: <A, E, R, E2, R2>(
    isBotWork: Effect.Effect<boolean, E2, R2>,
    start: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | E2 | BotsOffError, R | R2>;
  /** Like `hold`, for work that lasts: switching off interrupts it. */
  readonly run: <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.Effect<A, E | BotsOffError, R>;
  /** A worker that lives only while bots are on: interrupted by Off, started again by On. */
  readonly whileOn: <A, E, R>(worker: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  /** Saves a task that was refused while bots are off, for `startKept`. */
  readonly keep: (task: KeptTask) => Effect.Effect<void, BotSwitchWriteError>;
  /** Starts every kept task once bots are on, restarts included. A task that fails stays kept. */
  readonly startKept: <E, R>(
    start: (task: KeptTask) => Effect.Effect<void, E, R>,
  ) => Effect.Effect<never, never, R>;
  /** `stop` ends all bot work that already runs and returns once it has ended. */
  readonly set: <E>(
    request: BotSwitchRequest,
    stop: Effect.Effect<void, E>,
  ) => Effect.Effect<BotSwitchAnswer, StaleSwitchError | BotSwitchWriteError>;
}

/** Everything that starts bot work asks this one switch. Without a layer, bots are on. */
export const BotSwitch = Context.Reference<BotSwitchShape>("t3/bots/BotSwitch", {
  defaultValue: () => ({
    enabled: Effect.succeed(true),
    inForce: Effect.succeed(NEVER_TOLD),
    onSince: Effect.succeed(null),
    isBotThread: () => Effect.succeed(false),
    chats: Effect.succeed([]),
    resumesAfterRestart: () => Effect.succeed(false),
    hold: (start) => start,
    holdIf: (_isBotWork, start) => start,
    run: (work) => work,
    whileOn: (worker) => worker,
    keep: () => Effect.void,
    startKept: () => Effect.never,
    set: () => Effect.die("No bots switch is provided."),
  }),
});

const decodeFile = Schema.decodeUnknownEffect(Schema.fromJsonString(SwitchFile));
const encodeFile = Schema.encodeEffect(Schema.fromJsonString(SwitchFile));
const decodeKept = Schema.decodeUnknownEffect(Schema.fromJsonString(KeptTasks));
const encodeKept = Schema.encodeEffect(Schema.fromJsonString(KeptTasks));

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const store = yield* BotStore.BotStore;
  const scope = yield* Effect.scope;
  const file = path.join(config.stateDir, "bot-switch.json");
  const keptFile = path.join(config.stateDir, "bot-switch-kept.json");

  let state = yield* fs.readFileString(file).pipe(
    Effect.flatMap(decodeFile),
    Effect.catch((cause) =>
      cause._tag === "PlatformError" && cause.reason._tag === "NotFound"
        ? Effect.succeed(NEVER_TOLD)
        : Effect.logWarning("The bots switch is unreadable, so bots are off.").pipe(
            Effect.as(UNREADABLE),
          ),
    ),
  );
  // A restart ended every turn, so the saved switch is in force from the start.
  let inForce = state;
  let stopping: Fiber.Fiber<void, never> | undefined;
  const on = yield* Latch.make(state.enabled);
  const off = yield* Latch.make(!state.enabled);
  const changing = yield* Semaphore.make(1);
  // Every start holds one permit. Taking them all waits out the starts that were already past
  // the check; a start nested in another still gets its permit meanwhile.
  const starts = yield* Semaphore.make(PERMITS);

  const holdIf: BotSwitchShape["holdIf"] = <A, E, R, E2, R2>(
    isBotWork: Effect.Effect<boolean, E2, R2>,
    start: Effect.Effect<A, E, R>,
  ) =>
    starts.withPermit(
      Effect.gen(function* () {
        if (!state.enabled && (yield* isBotWork)) return yield* new BotsOffError();
        return yield* start;
      }),
    );
  const hold: BotSwitchShape["hold"] = (start) => holdIf(Effect.succeed(true), start);
  const run: BotSwitchShape["run"] = (work) =>
    hold(Effect.raceFirst(work, Effect.andThen(off.await, Effect.fail(new BotsOffError()))));
  const whileOn: BotSwitchShape["whileOn"] = <A, E, R>(worker: Effect.Effect<A, E, R>) => {
    // The outcome is wrapped, so a worker that itself ends with BotsOffError is not started again.
    const attempt: Effect.Effect<A, E, R> = on.await.pipe(
      Effect.andThen(run(Effect.exit(worker))),
      Effect.option,
      Effect.flatMap(Option.match({ onNone: () => attempt, onSome: (exit) => exit })),
    );
    return attempt;
  };

  const write = <E>(filePath: string, encoded: Effect.Effect<string, E>) =>
    encoded.pipe(
      Effect.flatMap((contents) => writeFileStringAtomically({ filePath, contents })),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.mapError((cause) => new BotSwitchWriteError({ cause })),
    );

  let kept = yield* fs.readFileString(keptFile).pipe(
    Effect.flatMap(decodeKept),
    Effect.catch((cause) =>
      cause._tag === "PlatformError" && cause.reason._tag === "NotFound"
        ? Effect.succeed<ReadonlyArray<KeptTask>>([])
        : Effect.logWarning("The tasks kept while bots were off are unreadable.").pipe(
            Effect.as<ReadonlyArray<KeptTask>>([]),
          ),
    ),
  );
  const keeping = yield* Semaphore.make(1);
  const added = yield* Latch.make(false);
  const changeKept = (change: (tasks: ReadonlyArray<KeptTask>) => ReadonlyArray<KeptTask>) =>
    keeping.withPermit(
      Effect.suspend(() => {
        const next = change(kept);
        return write(keptFile, encodeKept(next)).pipe(
          Effect.andThen(
            Effect.sync(() => {
              kept = next;
            }),
          ),
        );
      }).pipe(Effect.uninterruptible),
    );
  const keep: BotSwitchShape["keep"] = (task) =>
    changeKept((tasks) => [...tasks.filter(({ id }) => id !== task.id), task]).pipe(
      Effect.andThen(added.open),
      Effect.asVoid,
    );
  const startKept: BotSwitchShape["startKept"] = (start) =>
    whileOn(
      added.close.pipe(
        Effect.andThen(
          Effect.suspend(() =>
            Effect.forEach(
              kept,
              (task) =>
                start(task).pipe(
                  Effect.andThen(changeKept((tasks) => tasks.filter(({ id }) => id !== task.id))),
                  Effect.catchCause((cause) =>
                    Effect.logWarning("A kept bot task did not start.", { id: task.id, cause }),
                  ),
                ),
              { discard: true },
            ),
          ),
        ),
        Effect.andThen(added.await),
        Effect.forever,
      ),
    );

  const adopt = Effect.fnUntraced(function* (request: BotSwitchRequest) {
    const onSince =
      request.enabled && !state.enabled
        ? DateTime.toEpochMillis(yield* DateTime.now)
        : state.onSince;
    const next = { ...request, onSince };
    yield* write(file, encodeFile(next));
    state = next;
    yield* Effect.logInfo("Bots switch changed.", {
      enabled: next.enabled,
      revision: next.revision,
    });
    if (next.enabled) {
      if (stopping !== undefined) yield* Fiber.interrupt(stopping);
      stopping = undefined;
      inForce = next;
      yield* off.close;
      yield* on.open;
    } else {
      yield* on.close;
      yield* off.open;
    }
  });

  const stopAll = <E>(stop: Effect.Effect<void, E>) => {
    // The hub asks again as soon as it has an answer, so a stop that fails must not answer at once.
    const stopped: Effect.Effect<void> = stop.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Some bot work has not stopped.", {
          revision: state.revision,
          cause,
        }).pipe(
          Effect.andThen(Effect.sleep(RETRY_STOP_AFTER)),
          Effect.andThen(Effect.suspend(() => stopped)),
        ),
      ),
    );
    const startsEnded = starts.withPermits(PERMITS)(Effect.void);
    // A start under way can take minutes, so running turns are asked to stop beside it. It can
    // leave a turn in a thread that was already asked, so stopping then begins anew.
    return Effect.raceFirst(startsEnded, Effect.andThen(stopped, Effect.never)).pipe(
      Effect.andThen(stopped),
      Effect.andThen(
        Effect.suspend(() => {
          inForce = state;
          return Effect.logInfo("Bots switch is in force.", {
            enabled: state.enabled,
            revision: state.revision,
          });
        }),
      ),
    );
  };

  const set: BotSwitchShape["set"] = Effect.fn("BotSwitch.set")(function* (request, stop) {
    const work = yield* changing.withPermit(
      Effect.uninterruptible(
        Effect.gen(function* () {
          if (
            request.revision < state.revision ||
            (request.revision === state.revision && request.enabled !== state.enabled)
          ) {
            return yield* new StaleSwitchError();
          }
          const wasInForce = inForce === state;
          if (request.revision > state.revision) yield* adopt(request);
          if (state.enabled) return undefined;
          // Off again while off: nothing runs, so the new revision is in force at once.
          if (wasInForce && !inForce.enabled) inForce = state;
          if (inForce === state) return undefined;
          stopping ??= yield* Effect.forkIn(Effect.interruptible(stopAll(stop)), scope);
          return stopping;
        }),
      ),
    );
    if (work !== undefined) yield* Fiber.await(work).pipe(Effect.timeoutOption(ANSWER_WITHIN));
    return {
      enabled: request.enabled,
      revision: request.revision,
      applied: inForce.enabled === request.enabled && inForce.revision >= request.revision,
    };
  });

  return BotSwitch.of({
    enabled: Effect.sync(() => state.enabled),
    inForce: Effect.sync(() => ({
      enabled: inForce.enabled,
      revision: inForce.revision,
      changedAt: inForce.changedAt,
    })),
    onSince: Effect.sync(() => state.onSince),
    isBotThread: (id) => store.owner(id).pipe(Effect.map((bot) => bot !== undefined)),
    chats: store.list.pipe(
      Effect.map((bots) => bots.map(({ threadId }) => threadId)),
      Effect.orElseSucceed(() => []),
    ),
    resumesAfterRestart: Effect.fnUntraced(function* (id) {
      if (!state.enabled || (yield* store.owner(id))?.threadId !== id) return false;
      return yield* store.assertBudget(id).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
    }),
    hold,
    holdIf,
    run,
    whileOn,
    keep,
    startKept,
    set,
  });
});

export const layer = Layer.effect(BotSwitch, make);
