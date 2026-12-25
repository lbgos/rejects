import {
  CommandId,
  type OrchestrationV2ThreadShell,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as BotStore from "./BotStore.ts";
import { BOTS_OFF_STOP_REASON } from "./BotSwitch.ts";

const LIVE_STATUSES: ReadonlySet<OrchestrationV2ThreadShell["status"]> = new Set([
  "preparing",
  "starting",
  "running",
  "waiting",
]);
const isLive = (shell: OrchestrationV2ThreadShell) =>
  shell.activeRunId !== null ||
  (shell.activityRunStatus ?? null) !== null ||
  LIVE_STATUSES.has(shell.status) ||
  (shell.pendingBackgroundTasks?.length ?? 0) > 0;
/** Work that would start by itself later: a waiting queue, or a resume after a usage limit. */
const startsLater = (shell: OrchestrationV2ThreadShell) =>
  shell.status === "queued" || shell.limitRecovery?.autoResume === true;

/** An interrupt that failed for good is marked by nothing, so a turn still live by then is forced. */
const FORCE_AFTER_MS = 60_000;
const CHECK_EVERY = "5 seconds";

/** Stops every turn of every bot and of the threads below them, and returns once all have ended. */
export const makeStopBotWork = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const store = yield* BotStore.BotStore;
  let attempts = 0;
  /** When each run was first asked to stop. A later attempt goes on with the same minute. */
  const askedAt = new Map<RunId | ThreadId, number>();

  const botShells = Effect.gen(function* () {
    const index = yield* threads.listActiveShellIndex();
    const parents = new Map(index.map(({ id, lineage }) => [id, lineage.parentThreadId]));
    const owned: ThreadId[] = [];
    for (const { id } of index) {
      const seen = new Set<ThreadId>();
      let current: ThreadId | null = id;
      while (current !== null && !seen.has(current)) {
        seen.add(current);
        if ((yield* store.owner(current)) !== undefined) {
          owned.push(id);
          break;
        }
        current = parents.get(current) ?? null;
      }
    }
    if (owned.length === 0) return undefined;
    return yield* threads.getShellSnapshot({ location: "active", threadIds: owned });
  });

  /** The provider did not confirm the stop of this thread's turn. */
  const isUnresponsive = Effect.fnUntraced(function* (shell: OrchestrationV2ThreadShell) {
    const runId = shell.activeRunId ?? shell.latestRunId;
    if (runId === null) return false;
    const { turnItems } = yield* threads.getThreadRecords(shell.id, ["turnItems"], {
      turnItemTypes: ["run_interrupt_request"],
      turnItemRunIds: [runId],
    });
    return turnItems.some(
      (item) => item.type === "run_interrupt_request" && item.unresponsiveAt !== undefined,
    );
  });

  return Effect.fn("stopBotWork")(function* () {
    const attempt = `${DateTime.toEpochMillis(yield* DateTime.now)}:${++attempts}`;
    const stopped = new Set<ThreadId>();
    const forced = new Set<ThreadId>();
    /** Stops what still runs, children that appeared meanwhile included; true once nothing does. */
    const settle = Effect.gen(function* () {
      const snapshot = yield* botShells;
      if (snapshot === undefined) return { ended: true, sequence: 0 };
      const live = snapshot.threads.filter((shell) => isLive(shell) && !forced.has(shell.id));
      const later = snapshot.threads.filter((shell) => !isLive(shell) && startsLater(shell));
      // Cut halfway it could leave the agent running behind a run that counts as ended.
      const forceStop = (threadId: ThreadId) =>
        threads
          .forceStopThread({ threadId })
          .pipe(Effect.andThen(Effect.sync(() => forced.add(threadId))), Effect.uninterruptible);
      const stop = Effect.fnUntraced(function* (shell: OrchestrationV2ThreadShell) {
        const { id } = shell;
        const run = shell.activeRunId ?? shell.latestRunId ?? id;
        const now = DateTime.toEpochMillis(yield* DateTime.now);
        const asked = askedAt.get(run) ?? now;
        if (isLive(shell)) askedAt.set(run, asked);
        if (isLive(shell) && (now - asked >= FORCE_AFTER_MS || (yield* isUnresponsive(shell)))) {
          yield* forceStop(id);
        } else if (!stopped.has(id)) {
          stopped.add(id);
          yield* threads
            .dispatch({
              type: "thread.stop",
              commandId: CommandId.make(`command:bots-off:${attempt}:${id}`),
              threadId: id,
              reason: BOTS_OFF_STOP_REASON,
            })
            .pipe(
              Effect.catch((cause) =>
                Effect.gen(function* () {
                  if (!isLive(shell)) return yield* cause;
                  yield* forceStop(id);
                }),
              ),
            );
        }
      });
      // Every bot gets its stop before one that failed ends this attempt.
      const results = yield* Effect.forEach([...live, ...later], (shell) =>
        Effect.result(stop(shell)),
      );
      const failed = results.find(Result.isFailure);
      if (failed !== undefined) return yield* failed.failure;
      return {
        ended: live.every(({ id }) => forced.has(id)),
        sequence: snapshot.snapshotSequence,
      };
    });
    const first = yield* settle;
    if (first.ended) return;
    yield* threads.streamStoredEventsFrom({ afterSequence: first.sequence }).pipe(
      Stream.filter(({ event }) => !event.type.startsWith("message.")),
      Stream.map(() => undefined),
      // A run that stays silent sends no event when its minute is over.
      Stream.merge(Stream.tick(CHECK_EVERY)),
      // One check covers every event before it.
      Stream.buffer({ capacity: 1, strategy: "sliding" }),
      Stream.mapEffect(() => settle),
      Stream.takeUntil(({ ended }) => ended),
      Stream.runDrain,
    );
  });
});
