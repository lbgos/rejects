/** What the user asked for in their own message or schedule may write; any other run only reads. */
import { CommandId, MessageId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { BotSwitch, type KeptTask } from "../bots/BotSwitch.ts";
import * as BotStore from "../bots/BotStore.ts";
import { wakeLanguageLine } from "../bots/instructions.ts";
import { type ChatLanguage, chatLanguageOf } from "../bots/language.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../serverActivation.ts";

const CONTINUES_USER = "accounts:user:";
const CONTINUES_SERVER = "accounts:server:";

/** A wake that continues what the user asked for, after a sign-in, a passed check or a saved secret. */
export const continuesUser = (wake: BotStore.Wake) => wake.taskId.startsWith(CONTINUES_USER);

/** @public */
export const continuationText = (
  title: string,
  line: string,
  language: ChatLanguage,
  ended = false,
) =>
  `[${title}] ${line}\n${ended ? "" : "Continue that task now. "}Reply with the result for the user and send its gist with notify_user.\n${wakeLanguageLine(language)}`;

/** Whether the user's own message started the run that is active in this chat; unknown counts as no. */
const askedInChat = Effect.fn("Continuations.askedInChat")(
  function* (threads: Threads.ThreadManagementService["Service"], threadId: ThreadId) {
    const runId = (yield* threads.getThreadShell(threadId))?.activeRunId;
    if (!runId) return false;
    const run = (yield* threads.getThreadRecords(threadId, ["runs"], { runIds: [runId] })).runs[0];
    if (!run) return false;
    const message = (yield* threads.getThreadRecords(threadId, ["messages"], {
      messageIds: [run.userMessageId],
    })).messages[0];
    return message?.createdBy === "user" && message.scheduledTaskId === undefined;
  },
  Effect.orElseSucceed(() => false),
);

export const makeContinuations = Effect.gen(function* () {
  const bots = yield* BotStore.BotStore;
  const threads = yield* Threads.ThreadManagementService;
  const threadLaunch = yield* ThreadLaunch.ThreadLaunchService;
  const botSwitch = yield* BotSwitch;

  /** Unknown counts as no. */
  const startedByUser = Effect.fn("Continuations.startedByUser")(
    function* (scope: McpInvocationContext.McpInvocationScope, botThreadId: ThreadId) {
      const wake = scope.thread && (yield* bots.wake(scope.thread.threadId));
      if (wake)
        return wake.botThreadId === botThreadId && (wake.byUser === true || continuesUser(wake));
      return scope.thread?.threadId === botThreadId && (yield* askedInChat(threads, botThreadId));
    },
    Effect.orElseSucceed(() => false),
  );

  const startContinuation = Effect.fn("Continuations.startContinuation")(function* (
    input: KeptTask,
  ) {
    const bot = yield* bots.get(input.botThreadId);
    if (bot === undefined) return;
    const threadId = ThreadId.make(`bot-wake:${input.id}`);
    yield* bots.startWake({
      threadId,
      botThreadId: bot.threadId,
      taskId: `${input.writes ? CONTINUES_USER : CONTINUES_SERVER}${input.id}`,
      title: input.title,
    });
    yield* threadLaunch.launch({
      commandId: CommandId.make(input.id),
      threadId,
      projectId: bot.projectId,
      title: `${bot.name}: ${input.title}`,
      modelSelection: bot.modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      workspaceStrategy: { type: "root" },
      initialMessage: {
        messageId: MessageId.make(input.id),
        text: continuationText(
          input.title,
          input.line,
          yield* chatLanguageOf(threads, bot.threadId),
          input.ended,
        ),
        attachments: [],
      },
      createdBy: "agent",
      creationSource: "server",
    });
  }, botSwitch.hold);

  /** The user finished their part, so while bots are off the task waits for On. */
  const continueTask = Effect.fn("Continuations.continueTask")(
    function* (input: KeptTask) {
      const onSince = yield* botSwitch.onSince;
      yield* startContinuation(input).pipe(
        // Off can also cut a start halfway; the stable ids make starting it again safe.
        Effect.catch((cause) =>
          Effect.gen(function* () {
            // On may have come right after the refusal.
            const wasOff = !(yield* botSwitch.enabled) || (yield* botSwitch.onSince) !== onSince;
            if (!wasOff) return yield* cause;
            yield* botSwitch.keep(input);
          }),
        ),
      );
    },
    Effect.ignore({ log: true }),
  );

  return { startedByUser, startContinuation, continueTask };
});

/** Starts the tasks `continueTask` kept while bots were off. */
export const layerKept = Layer.effectDiscard(
  Effect.gen(function* () {
    const { startContinuation } = yield* makeContinuations;
    const botSwitch = yield* BotSwitch;
    yield* forkParked(botSwitch.startKept(startContinuation));
  }),
);
