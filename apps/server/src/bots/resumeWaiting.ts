import { runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import type { OrchestrationV2Run, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { neverStarted } from "../orchestration-v2/RestartBackgroundNote.ts";
import { continueRestartedRun } from "../orchestration-v2/RestartContinuation.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { BotSwitch } from "./BotSwitch.ts";

const resumeChat = Effect.fnUntraced(function* (threadId: ThreadId) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const { runs } = yield* threads.getThreadRecords(threadId, ["runs"]);
  if (!runs.some((run) => run.status === "queued" && run.queueHeld !== true)) return;
  const last = runs.reduce<OrchestrationV2Run | undefined>(
    (latest, run) =>
      run.status !== "queued" && !neverStarted(run) && (!latest || runRanAfter(run, latest))
        ? run
        : latest,
    undefined,
  );
  // The answer the restart cut goes first; once a later turn ran, it would be skipped.
  if (last !== undefined && (yield* orchestrator.hasRestartContinuation(last.id)))
    yield* continueRestartedRun({ threadId, sourceRunId: last.id });
  yield* orchestrator.startQueuedRun(threadId);
});

/**
 * Starts what a restart left waiting in bots' own chats. It runs before commands are taken, so a
 * message sent meanwhile queues behind it. Finding nothing to do changes nothing.
 */
export const resumeWaitingBotChats = Effect.gen(function* () {
  const botSwitch = yield* BotSwitch;
  for (const threadId of yield* botSwitch.chats) {
    if (!(yield* botSwitch.resumesAfterRestart(threadId))) continue;
    yield* resumeChat(threadId).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not start what waits in a bot's chat", { threadId, cause }),
      ),
    );
  }
}).pipe(Effect.withSpan("bots.resumeWaitingChats"));
