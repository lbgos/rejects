import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { USER_STOP_REASON } from "../orchestration-v2/RunExecutionService.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as Signs from "./BotSigns.ts";
import * as Store from "./BotStore.ts";

const chat = ThreadId.make("bot");
const research = ThreadId.make("research");
const runId = RunId.make("run");
const at = DateTime.makeUnsafe("2026-12-27T00:00:00Z");
const bots = new Map([
  [chat, "Main"],
  [research, "Research"],
]);

const message = (
  id: string,
  over: Partial<OrchestrationV2ConversationMessage> = {},
): OrchestrationV2ConversationMessage => ({
  id: MessageId.make(id),
  threadId: chat,
  runId,
  nodeId: null,
  role: "user",
  text: "Find the backups",
  attachments: [],
  streaming: false,
  createdBy: "user",
  creationSource: "web",
  createdAt: at,
  updatedAt: at,
  ...over,
});

const run = (
  status: OrchestrationV2Run["status"],
  userMessageId: string,
  threadId = chat,
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`run:${status}:${userMessageId}`),
  type: "run.updated",
  threadId,
  occurredAt: at,
  payload: {
    id: runId,
    threadId,
    ordinal: 1,
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
    providerThreadId: null,
    userMessageId: MessageId.make(userMessageId),
    rootNodeId: null,
    activeAttemptId: null,
    status,
    requestedAt: at,
    startedAt: at,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  },
});

type Body =
  | { readonly type: "assistant_message"; readonly text: string }
  | { readonly type: "run_interrupt_request"; readonly message: string }
  | { readonly type: "dynamic_tool"; readonly toolName: string; readonly input: unknown }
  | {
      readonly type: "secret_request";
      readonly label: string;
      readonly reason: string;
      readonly secretStatus: "pending" | "saved";
    };

const item = (
  id: string,
  body: Body,
  status: OrchestrationV2TurnItem["status"] = "running",
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`item:${id}:${status}`),
  type: "turn-item.updated",
  threadId: chat,
  runId,
  occurredAt: at,
  payload: {
    id: TurnItemId.make(id),
    threadId: chat,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status,
    title: null,
    startedAt: at,
    completedAt: null,
    updatedAt: at,
    ...(body.type === "assistant_message"
      ? { ...body, messageId: MessageId.make(id), streaming: false }
      : body),
  } as OrchestrationV2TurnItem,
});

const tool = (
  id: string,
  toolName: string,
  input: unknown = {},
  status?: OrchestrationV2TurnItem["status"],
) => item(id, { type: "dynamic_tool", toolName, input }, status);

const said = (
  id: string,
  over: Partial<OrchestrationV2ConversationMessage> = {},
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`message:${id}`),
  type: "message.updated",
  threadId: chat,
  runId,
  occurredAt: at,
  payload: message(id, over),
});

const layer = (messages: ReadonlyArray<OrchestrationV2ConversationMessage>) =>
  Signs.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(Store.BotStore)({
          get: (id) =>
            Effect.succeed(
              bots.has(id) ? ({ threadId: id, name: bots.get(id)! } as never) : undefined,
            ),
        }),
        Layer.mock(Threads.ThreadManagementService)({
          streamDomainEvents: Stream.empty,
          getThreadRecords: () =>
            Effect.succeed({ messages } as unknown as OrchestrationV2ThreadProjection),
        }),
      ),
    ),
  );

const wait = (seconds: number) => TestClock.adjust(`${seconds} seconds`);

it.effect("says what a silent run the owner started is doing, at most every 15 s", () =>
  Effect.gen(function* () {
    const signs = yield* Signs.BotSigns;
    const sign = signs.sign(chat);
    yield* signs.observe(run("running", "asked"));
    yield* wait(14);
    assert.isUndefined(yield* sign);
    yield* wait(1);
    assert.equal(yield* sign, "Still thinking");

    // The step changes; the line holds for its 15 seconds.
    yield* signs.observe(tool("search", "mcp__t3-code__web_search", { query: "token=abc" }));
    yield* wait(14);
    assert.equal(yield* sign, "Still thinking");
    yield* wait(1);
    assert.equal(yield* sign, "Searching the web");

    // Text goes with the line; silence after it brings one back.
    yield* signs.observe(item("said", { type: "assistant_message", text: "On it." }, "completed"));
    assert.isUndefined(yield* sign);
    yield* signs.observe(tool("search", "mcp__t3-code__web_search", {}, "completed"));
    yield* signs.observe(tool("ask", "t3-code.t3_thread_wait", { threadId: research }));
    yield* wait(15);
    assert.equal(yield* sign, "Asking Research");

    // The bot's own status line counts as a sign.
    yield* signs.observe(tool("line", "t3-code.status", { text: "Reading" }, "completed"));
    assert.isUndefined(yield* sign);

    // The owner writes into the silent run: the old line goes and the 15 s start again.
    yield* wait(20);
    yield* signs.observe(said("bot-says", { createdBy: "agent" }));
    assert.equal(yield* sign, "Asking Research");
    yield* signs.observe(said("more"));
    yield* wait(14);
    assert.isUndefined(yield* sign);
    yield* wait(1);
    assert.equal(yield* sign, "Asking Research");
    // The same message reported again is not new words.
    yield* signs.observe(said("more"));
    assert.equal(yield* sign, "Asking Research");

    // A card that waits for the owner: the bot is not working on anything.
    const card = { type: "secret_request", label: "Key", reason: "to sign in" } as const;
    yield* signs.observe(item("card", { ...card, secretStatus: "pending" }, "waiting"));
    yield* wait(60);
    assert.isUndefined(yield* sign);
    yield* signs.observe(item("card", { ...card, secretStatus: "saved" }, "completed"));
    yield* wait(15);
    assert.equal(yield* sign, "Asking Research");

    // The turn is over and the run waits for its checkpoint.
    yield* signs.observe(run("waiting", "asked"));
    yield* wait(60);
    assert.isUndefined(yield* sign);
  }).pipe(Effect.provide(layer([message("asked")]))),
);

it.effect("shows no sign once the owner stopped the run, while it still winds down", () =>
  Effect.gen(function* () {
    const signs = yield* Signs.BotSigns;
    const stop = (message: string) =>
      item(message, { type: "run_interrupt_request", message }, "completed");
    yield* signs.observe(run("running", "asked"));
    yield* wait(15);
    // Only the owner's stop: a stop of the server's own ends the run itself.
    yield* signs.observe(stop("Stopped by the server."));
    assert.equal(yield* signs.sign(chat), "Still thinking");
    yield* signs.observe(stop(USER_STOP_REASON));
    assert.isUndefined(yield* signs.sign(chat));
    // The provider takes its time: the run reports on, and a last tool starts.
    yield* signs.observe(run("running", "asked"));
    yield* signs.observe(tool("late", "t3-code.web_search"));
    yield* wait(60);
    assert.isUndefined(yield* signs.sign(chat));
  }).pipe(Effect.provide(layer([message("asked")]))),
);

it.effect("speaks the chat's language", () =>
  Effect.gen(function* () {
    const signs = yield* Signs.BotSigns;
    yield* signs.observe(run("running", "asked"));
    yield* wait(15);
    assert.equal(yield* signs.sign(chat), "Еще думаю");
  }).pipe(Effect.provide(layer([message("asked", { text: "Что с бекапами?" })]))),
);

it.effect("stays quiet for wakes, schedules, other agents and threads that are not a chat", () =>
  Effect.gen(function* () {
    const signs = yield* Signs.BotSigns;
    for (const id of ["scheduled", "agent", "bot", "server", "mcp"]) {
      yield* signs.observe(run("running", id === "server" ? "bots:notice:1" : id));
      yield* wait(60);
      assert.isUndefined(yield* signs.sign(chat), id);
      yield* signs.observe(run("completed", id));
    }
    const wakeThread = ThreadId.make("wake");
    yield* signs.observe(run("running", "asked", wakeThread));
    yield* wait(60);
    assert.isUndefined(yield* signs.sign(wakeThread));
  }).pipe(
    Effect.provide(
      layer([
        message("asked"),
        message("scheduled", { scheduledTaskId: "task" as never }),
        message("agent", { createdBy: "agent" }),
        message("bot", { senderThreadId: research }),
        message("bots:notice:1"),
        message("mcp", { creationSource: "mcp" }),
      ]),
    ),
  ),
);
