import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  type BotRecord,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Config from "../config.ts";
import * as Projections from "../orchestration-v2/ProjectionStore.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as Lifecycle from "../serverLifecycleEvents.ts";
import * as Memory from "./BotMemoryStore.ts";
import * as Segments from "./BotSegments.ts";
import * as Store from "./BotStore.ts";
import { wakeMessage } from "./instructions.ts";
import { setDefaultChatLanguage } from "./language.ts";
import { legacyNote } from "./memory.ts";
import { RunCards, type Withdrawn } from "./RunCards.ts";

const at = DateTime.makeUnsafe("2026-11-05T12:00:00Z");
const chat = ThreadId.make("homelab");
const context = ProviderThreadId.make("provider-thread:homelab");
const instance = ProviderInstanceId.make("opencode");

const run = (
  threadId: ThreadId,
  ordinal: number,
  userMessageId = `user:${ordinal}`,
): OrchestrationV2Run => ({
  id: RunId.make(`${threadId}:run:${ordinal}`),
  threadId,
  ordinal,
  providerInstanceId: instance,
  modelSelection: { instanceId: instance, model: "deepseek" },
  providerThreadId: context,
  userMessageId: MessageId.make(userMessageId),
  rootNodeId: null,
  activeAttemptId: null,
  status: "completed",
  requestedAt: at,
  startedAt: at,
  completedAt: at,
  checkpointId: null,
  contextHandoffId: null,
});
const ended = (payload: OrchestrationV2Run): OrchestrationV2DomainEvent => ({
  id: EventId.make(`event:${payload.id}`),
  type: "run.updated",
  threadId: payload.threadId,
  occurredAt: at,
  payload,
});
const reply = (r: OrchestrationV2Run, text: string, n = 0): OrchestrationV2ConversationMessage => ({
  id: MessageId.make(`reply:${r.id}:${n}`),
  threadId: r.threadId,
  runId: r.id,
  nodeId: null,
  role: "assistant",
  text,
  attachments: [],
  streaming: false,
  createdAt: at,
  updatedAt: at,
  createdBy: "agent",
  creationSource: "server",
});
const projection = (
  threadId: ThreadId,
  parts: Partial<OrchestrationV2ThreadProjection>,
): OrchestrationV2ThreadProjection => ({
  thread: {
    id: threadId,
    projectId: ProjectId.make("bots"),
    title: threadId,
    providerInstanceId: instance,
    modelSelection: { instanceId: instance, model: "deepseek" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: context,
    lineage: { parentThreadId: null, rootThreadId: threadId, relationshipToParent: null },
    forkedFrom: null,
    createdAt: at,
    updatedAt: at,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    createdBy: "user",
    creationSource: "web",
  },
  runs: [],
  attempts: [],
  nodes: [],
  subagents: [],
  providerSessions: [],
  providerThreads: [
    {
      id: context,
      driver: ProviderDriverKind.make("opencode"),
      providerInstanceId: instance,
      providerSessionId: null,
      appThreadId: threadId,
      ownerNodeId: null,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      createdAt: at,
      updatedAt: at,
    },
  ],
  providerTurns: [],
  runtimeRequests: [],
  messages: [],
  plans: [],
  turnItems: [],
  checkpointScopes: [],
  checkpoints: [],
  contextHandoffs: [],
  contextTransfers: [],
  visibleTurnItems: [],
  updatedAt: at,
  ...parts,
});

const base = Store.layer.pipe(
  Layer.provideMerge(Config.layerTest(process.cwd(), { prefix: "bot-segments-" })),
  Layer.provideMerge(NodeServices.layer),
);
const homelab = {
  name: "Homelab",
  persona: "Watch the homelab.",
  modelSelection: { instanceId: instance, model: "deepseek" },
  dailyTokenCap: 100_000,
  threadId: chat,
  projectId: ProjectId.make("bots"),
  createdAt: "2026-11-05T00:00:00Z",
  unread: false,
  lastNotification: null,
  notifiedAt: null,
};

/** A wake's steps in order: its messages, and `{ tool }` for the calls between them. */
type WakeStep = string | { readonly tool: string };
const steps = (r: OrchestrationV2Run, wakeSteps: ReadonlyArray<WakeStep>) => {
  const item = (n: number) => ({
    id: TurnItemId.make(`item:${r.id}:${n}`),
    threadId: r.threadId,
    runId: r.id,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: n,
    status: "completed" as const,
    title: null,
    startedAt: at,
    completedAt: at,
    updatedAt: at,
  });
  return {
    messages: wakeSteps.flatMap((step, n) => (typeof step === "string" ? [reply(r, step, n)] : [])),
    turnItems: wakeSteps.map((step, n): OrchestrationV2TurnItem =>
      typeof step === "string"
        ? {
            ...item(n),
            type: "assistant_message",
            messageId: reply(r, step, n).id,
            text: step,
            streaming: false,
          }
        : { ...item(n), type: "dynamic_tool", toolName: step.tool, input: {} },
    ),
  };
};
const endWake = (
  bots: Store.BotStore["Service"],
  latest: ThreadId,
  texts: ReadonlyArray<WakeStep>,
  notify?: string,
  patch: Partial<OrchestrationV2Run> = {},
  chatOpen = false,
) =>
  Effect.gen(function* () {
    yield* bots.startWake({ threadId: latest, botThreadId: chat, taskId: "watch", title: "watch" });
    // With the chat open, a notification only becomes the preview.
    if (notify !== undefined) yield* (chatOpen ? bots.preview : bots.notify)(latest, notify);
    const wakeRun = { ...run(latest, 1), ...patch };
    const commands: OrchestrationV2ServerCommand[] = [];
    const drained = yield* Deferred.make<void>();
    yield* Layer.build(
      Segments.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(Store.BotStore, bots),
            Layer.mock(RunCards)({ settle: Effect.void }),
            Layer.mock(Lifecycle.ServerLifecycleEvents)({ awaitReady: Effect.void }),
            Layer.mock(Threads.ThreadManagementService)({
              streamDomainEvents: Stream.make(ended(wakeRun)).pipe(
                Stream.ensuring(Deferred.succeed(drained, undefined)),
              ),
              getThreadShell: () => Effect.succeed(null),
              getThreadRecords: (threadId) =>
                Effect.succeed(
                  threadId === latest
                    ? projection(latest, {
                        runs: [wakeRun],
                        ...steps(wakeRun, texts),
                      })
                    : projection(threadId, {}),
                ),
              dispatch: (command) =>
                Effect.sync(() => {
                  commands.push(command);
                  return { sequence: 1, storedEvents: [] };
                }),
            }),
          ),
        ),
      ),
    );
    yield* Deferred.await(drained);
    return commands.map((c) =>
      c.type === "message.record"
        ? [c.type, c.threadId, c.text]
        : [c.type, c.type === "thread.delete" ? c.threadId : null],
    );
  });

const layerMemory = Layer.effect(Memory.BotMemoryStore, Memory.makeMemoryStore).pipe(
  Layer.provide(NodeSqliteClient.layer({ filename: ":memory:" })),
);
const typed = (text: string): OrchestrationV2ConversationMessage => ({
  ...reply(run(chat, 1), text),
  role: "user",
  createdBy: "user",
});
const botTurns = (
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
  broken: Partial<Context.Service.Shape<typeof Memory.BotMemoryStore>> = {},
  bot: BotRecord = homelab,
  others: ReadonlyArray<BotRecord> = [],
  stored: Partial<OrchestrationV2ThreadProjection> = {},
  withdrawn: ReadonlyArray<Withdrawn> = [],
) =>
  Effect.gen(function* () {
    const memory = yield* Memory.BotMemoryStore;
    return yield* Segments.BotTurns.pipe(
      Effect.provide(
        Segments.turnsLayer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(Memory.BotMemoryStore, { ...memory, ...broken }),
              Layer.mock(RunCards)({ withdrawnFrom: () => Effect.succeed(withdrawn) }),
              Layer.mock(Store.BotStore)({
                botFor: () => Effect.succeed(bot),
                list: Effect.succeed(
                  [bot, ...others].map((b) => ({
                    ...b,
                    tokensToday: 0,
                    usage: [],
                    stopped: false,
                    resumesAt: null,
                  })),
                ),
                previousWake: () => Effect.undefined,
                timeZone: Effect.succeed("Europe/Kyiv"),
              }),
              Layer.mock(Projections.ProjectionStoreV2)({
                getThreadRecords: (id, _fields, filter) =>
                  Effect.succeed(
                    projection(id, {
                      ...stored,
                      messages: id === chat ? messages : [],
                      turnItems: (stored.turnItems ?? []).filter(
                        (item) =>
                          filter?.turnItemTypes?.includes(item.type) !== false &&
                          filter?.turnItemRunIds?.includes(item.runId) !== false,
                      ),
                    }) as never,
                  ),
              }),
            ),
          ),
        ),
      ),
    );
  });

it.effect.each([
  { turn: "a wake", threadId: ThreadId.make("bot-wake:quiz") },
  { turn: "a chat turn", threadId: chat },
])(
  "$turn's context names the chat language and local time and carries the user's shared notes",
  ({ threadId }) =>
    Effect.gen(function* () {
      const memory = yield* Memory.BotMemoryStore;
      yield* memory.edit("you", () => [legacyNote("Metric units.", "2026-11-01T00:00:00Z")]);
      const turns = yield* botTurns([typed("чё там по хостам?")]);
      yield* TestClock.setTime(Date.parse("2026-11-08T12:00:00Z"));
      const turnContext = yield* turns.forTurn({
        run: run(threadId, 2),
        providerThreadId: context,
        message: "чё там по хостам?",
      });
      assert.include(turnContext, "Chat language: Russian. Write every line in it.");
      assert.match(turnContext ?? "", /^Now: Sunday, 2026-11-08 \d{2}:\d{2} Europe\/Kyiv /m);
      assert.include(turnContext, "- Metric units.");
    }).pipe(Effect.provide(layerMemory)),
);

it.effect("a turn on words that fit Russian and Ukrainian goes by the words", () =>
  Effect.gen(function* () {
    const at = (text: string, minute: number) => ({
      ...typed(text),
      createdAt: DateTime.makeUnsafe(minute * 60_000),
    });
    const turns = yield* botTurns([at("що там з бекапами?", 1), at("Какая погода завтра?", 2)]);
    const turnContext = yield* turns.forTurn({
      run: run(chat, 2),
      providerThreadId: context,
      message: "Какая погода завтра?",
    });
    assert.include(
      turnContext,
      "Chat language: Russian or Ukrainian, the one the user's newest words are in; Ukrainian where they fit both. Write every line in it.",
    );
  }).pipe(Effect.provide(layerMemory)),
);

it.effect.each([
  { turn: "chat turn", threadId: chat },
  { turn: "wake", threadId: ThreadId.make("bot-wake:quiz") },
])("a standalone bot's $turn carries no notes, shared or its own", ({ threadId }) =>
  Effect.gen(function* () {
    const memory = yield* Memory.BotMemoryStore;
    yield* memory.edit("you", () => [legacyNote("Metric units.", "2026-11-01T00:00:00Z")]);
    yield* memory.edit(chat, () => [legacyNote("Hosts are in rack B.", "2026-11-01T00:00:00Z")]);
    const turns = yield* botTurns(
      [typed("metric units in rack B?")],
      {},
      {
        ...homelab,
        standalone: true,
      },
    );
    const turnContext = (yield* turns.forTurn({
      run: run(threadId, 2),
      providerThreadId: context,
      message: "metric units in rack B?",
    }))!;
    assert.include(turnContext, "Now: ");
    for (const absent of ["Metric units.", "rack B.", "shared by all bots", "Memory ("])
      assert.notInclude(turnContext, absent);
  }).pipe(Effect.provide(layerMemory)),
);

it.effect.each([
  { who: "a bot in the group", inGroup: true },
  { who: "a bot outside it", inGroup: false },
])("a memory group's notes reach $who only when it is in the group", ({ inGroup }) =>
  Effect.gen(function* () {
    const memory = yield* Memory.BotMemoryStore;
    yield* memory.edit(Memory.groupScope("life"), () => [
      legacyNote("Wants to run a marathon in May.", "2026-11-01T00:00:00Z"),
    ]);
    const deep = { ...homelab, threadId: ThreadId.make("deep"), name: "Deep" };
    const turns = yield* botTurns(
      [typed("How is the marathon plan?")],
      {},
      inGroup ? { ...homelab, sharedMemory: "life" } : homelab,
      [{ ...deep, sharedMemory: "life" }],
    );
    const turnContext = (yield* turns.forTurn({
      run: run(chat, 2),
      providerThreadId: context,
      message: "How is the marathon plan?",
    }))!;
    if (inGroup) {
      assert.include(turnContext, "Group notes, shared with Deep alone");
      assert.include(turnContext, "- Wants to run a marathon in May.");
    } else assert.notInclude(turnContext, "marathon in May");
  }).pipe(Effect.provide(layerMemory)),
);

it.effect("recalls a matching note the core leaves out, once per provider thread", () =>
  Effect.gen(function* () {
    const memory = yield* Memory.BotMemoryStore;
    const filler = (n: number, length: number) =>
      legacyNote(
        `${n} ${"заметка про бэкапы ".repeat(20)}`.slice(0, length),
        `2026-11-0${n}T00:00:00Z`,
      );
    const places =
      "Хосты: node1 в стойке, node2 под столом, роутер над дверью, коммутатор возле окна, принтер в коридоре.";
    const racks = legacyNote(places, "2026-10-01T00:00:00Z");
    yield* memory.edit(chat, () => [
      racks,
      filler(1, 298),
      filler(2, 298),
      filler(3, 298),
      filler(4, 90),
    ]);
    const turns = yield* botTurns([typed("Где стоит node2?")]);
    const ask = (ordinal: number) =>
      turns.forTurn({
        run: run(chat, ordinal),
        providerThreadId: context,
        message: "Где стоит node2?",
      });
    const first = yield* ask(2);
    assert.include(first, "(1 more note: memory_search finds them)");
    assert.include(first, `[2026-10-01] ${places}`);
    assert.notInclude(yield* ask(3), "Хосты");
    const stored = yield* memory.page(chat, { offset: 0, limit: 10 });
    assert.equal(stored.notes.find((note) => note.id === racks.id)?.useCount, 1);
    const wake = yield* turns.forTurn({
      run: run(ThreadId.make("bot-wake:racks"), 1),
      providerThreadId: ProviderThreadId.make("provider-thread:racks"),
      message: wakeMessage("Хосты", places, "ru"),
    });
    assert.include(wake, `[2026-10-01] ${places}`);
  }).pipe(Effect.provide(layerMemory)),
);

it.effect("keeps the core when recall and the use count fail", () =>
  Effect.gen(function* () {
    const memory = yield* Memory.BotMemoryStore;
    yield* memory.edit("you", () => [legacyNote("Metric units.", "2026-11-01T00:00:00Z")]);
    const failing = Effect.fail(new Memory.BotMemoryError({ operation: "write" }));
    const turns = yield* botTurns([typed("Где стоит node2?")], {
      search: () => failing,
      touch: () => failing,
    });
    const turnContext = yield* turns.forTurn({
      run: run(chat, 2),
      providerThreadId: context,
      message: "Где стоит node2?",
    });
    assert.include(turnContext, "- Metric units.");
  }).pipe(Effect.provide(layerMemory)),
);

it.effect("posts a notified wake's last message to the bot chat and prunes old wakes", () =>
  Effect.gen(function* () {
    const bots = yield* Store.BotStore;
    yield* bots.put(homelab);
    const wake = (n: number) => ThreadId.make(`bot-wake:${n}`);
    for (let n = 0; n < Store.WAKES_KEPT; n++) {
      yield* TestClock.adjust("1 minute");
      yield* bots.startWake({
        threadId: wake(n),
        botThreadId: chat,
        taskId: "watch",
        title: "watch",
      });
      yield* bots.endWake(wake(n), "no change");
    }
    yield* TestClock.adjust("1 minute");
    const latest = wake(Store.WAKES_KEPT);
    const commands = yield* endWake(
      bots,
      latest,
      [
        "HDD: нового нет. Теперь свитч.",
        { tool: "mcp__t3-code__web_browse" },
        "Свитч: два новых лота.\nОстальное без изменений.",
      ],
      "Свитч: два новых лота.",
    );
    assert.deepEqual(commands, [
      ["message.record", chat, "Свитч: два новых лота.\nОстальное без изменений."],
      ["thread.delete", wake(0)],
    ]);
    assert.equal((yield* bots.get(chat))?.lastNotification, "Свитч: два новых лота.");
    assert.equal(
      (yield* bots.wake(latest))?.result,
      "Свитч: два новых лота. / Остальное без изменений.",
    );
  }).pipe(Effect.provide(base)),
);

it.effect.each([
  {
    name: "the digest written before its push",
    notify: "Дайджест: XSS в uBlock Origin, Qwen4-Max.",
    want: [["message.record", chat, "1. XSS в uBlock Origin.\n2. Qwen4-Max."]],
  },
  {
    name: "the digest while the chat is open",
    notify: "Дайджест: XSS в uBlock Origin, Qwen4-Max.",
    chatOpen: true,
    want: [["message.record", chat, "1. XSS в uBlock Origin.\n2. Qwen4-Max."]],
  },
  {
    name: "the answer once when it repeats the notification",
    notify: "1. XSS в uBlock Origin.\n2. Qwen4-Max.",
    want: [["message.record", chat, "1. XSS в uBlock Origin.\n2. Qwen4-Max."]],
  },
])("a notified wake posts $name", ({ notify, chatOpen, want }) =>
  Effect.gen(function* () {
    const bots = yield* Store.BotStore;
    yield* bots.put(homelab);
    yield* TestClock.adjust("1 minute");
    const commands = yield* endWake(
      bots,
      ThreadId.make("bot-wake:digest"),
      [
        { tool: "mcp__t3-code__web_browse" },
        "1. XSS в uBlock Origin.\n2. Qwen4-Max.",
        { tool: "mcp__t3-code__notify_user" },
        "Дайджест отправлен.",
      ],
      notify,
      {},
      chatOpen,
    );
    assert.deepEqual(commands, want);
    assert.equal((yield* bots.get(chat))?.lastNotification, notify);
  }).pipe(Effect.provide(base)),
);

it.effect("keeps a quiet wake out of the bot chat and its preview", () =>
  Effect.gen(function* () {
    const bots = yield* Store.BotStore;
    yield* bots.put({ ...homelab, lastNotification: "hi", notifiedAt: "1970-01-01T00:00:00Z" });
    yield* TestClock.adjust("1 hour");
    const latest = ThreadId.make("bot-wake:quiet");
    assert.deepEqual(yield* endWake(bots, latest, ["no change"]), []);
    assert.equal((yield* bots.get(chat))?.lastNotification, "hi");
    assert.equal((yield* bots.wake(latest))?.result, "no change");
  }).pipe(Effect.provide(base)),
);

it.effect.each([
  { spent: 0, want: { id: "bots:keepwarm:homelab:run:1:1", text: "Reply with only: ok" } },
  { spent: 95_000, want: { id: "bots:compact:homelab:run:1", text: "/compact" } },
])(
  "nudges a Claude chat 5 minutes before its cache expires, timed from persisted state after a restart (spent $spent)",
  ({ spent, want }) =>
    Effect.gen(function* () {
      const bots = yield* Store.BotStore;
      yield* bots.put(homelab);
      const claude = ProviderInstanceId.make("claudeAgent");
      const opus = { instanceId: claude, model: "claude-opus-5-5" };
      const turn = { ...run(chat, 1), providerInstanceId: claude, modelSelection: opus };
      const records = projection(chat, {
        runs: [turn],
        providerTurns: [
          {
            providerThreadId: context,
            tokenUsage: {
              usedTokens: 180_000,
              promptCacheExpiresAt: DateTime.formatIso(DateTime.add(at, { minutes: 60 })),
              updatedAt: DateTime.formatIso(at),
            },
          } as never,
        ],
      });
      yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.add(at, { minutes: 30 })));
      if (spent > 0) yield* bots.charge(chat, "turn:earlier", spent);
      const commands = yield* Queue.unbounded<OrchestrationV2ServerCommand>();
      yield* Layer.build(
        Segments.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(Store.BotStore, bots),
              Layer.mock(RunCards)({ settle: Effect.void }),
              Layer.mock(Lifecycle.ServerLifecycleEvents)({ awaitReady: Effect.void }),
              Layer.mock(Threads.ThreadManagementService)({
                streamDomainEvents: Stream.never,
                getThreadRecords: () => Effect.succeed(records),
                dispatch: (command) =>
                  Queue.offer(commands, command).pipe(Effect.as({ sequence: 1, storedEvents: [] })),
              }),
            ),
          ),
        ),
      );
      yield* TestClock.adjust("24 minutes");
      assert.isTrue(Option.isNone(yield* Queue.poll(commands)));
      yield* TestClock.adjust("2 minutes");
      const command = yield* Queue.take(commands);
      assert.deepInclude(command, {
        type: "message.dispatch",
        messageId: MessageId.make(want.id),
        text: want.text,
        createdBy: "agent",
        creationSource: "server",
      });
    }).pipe(Effect.provide(base)),
);

it.effect("posts a stopped wake's notice once while the next wakes stop the same way", () =>
  Effect.gen(function* () {
    const bots = yield* Store.BotStore;
    yield* bots.put(homelab);
    const stopped = (n: number) => {
      const threadId = ThreadId.make(`bot-wake:stopped-${n}`);
      return TestClock.adjust("1 hour").pipe(
        Effect.andThen(endWake(bots, threadId, [], undefined, { status: "interrupted" })),
      );
    };
    const notice = ["message.record", chat, "watch interrupted: no error reported."];
    assert.deepEqual(yield* stopped(1), [notice]);
    assert.deepEqual(yield* stopped(2), []);
    assert.deepEqual(
      yield* TestClock.adjust("1 hour").pipe(
        Effect.andThen(endWake(bots, ThreadId.make("bot-wake:ok"), ["no change"])),
      ),
      [],
    );
    assert.deepEqual(yield* stopped(3), [notice]);
    const startedAt = DateTime.makeUnsafe("2026-11-08T01:34:49Z");
    const stall = yield* endWake(bots, ThreadId.make("bot-wake:stall"), [], undefined, {
      status: "interrupted",
      startedAt,
      completedAt: DateTime.add(startedAt, { minutes: 16 }),
    });
    assert.deepEqual(stall, [
      ["message.record", chat, "watch interrupted: the model did not answer for 15 minutes."],
    ]);
  }).pipe(Effect.provide(base)),
);

it.effect("a capped bot's failed wake names the cap and its resume time in the chat language", () =>
  Effect.gen(function* () {
    yield* Effect.acquireRelease(
      Effect.sync(() => setDefaultChatLanguage("ru")),
      () => Effect.sync(() => setDefaultChatLanguage("en")),
    );
    const bots = yield* Store.BotStore;
    yield* bots.put(homelab);
    yield* bots.charge(chat, "turn:cap", homelab.dailyTokenCap);
    const latest = ThreadId.make("bot-wake:capped");
    const commands = yield* endWake(bots, latest, [], undefined, { status: "failed" });
    assert.lengthOf(commands, 1);
    const [type, threadId] = commands[0]!;
    const text = commands[0]![2] ?? "";
    assert.equal(type, "message.record");
    assert.equal(threadId, chat);
    assert.match(
      text,
      /^watch: сбой: дневной лимит токенов исчерпан, работа возобновится в \d{2}:\d{2}\.$/u,
    );
    assert.equal((yield* bots.get(chat))?.lastNotification, text);
  }).pipe(Effect.provide(base)),
);

/** A run and what it stored: `stop` is the reason on its interrupt request, `tools` what began. */
interface Past {
  readonly status: OrchestrationV2Run["status"];
  readonly stop?: string;
  readonly tools?: ReadonlyArray<string>;
  readonly message?: string;
  readonly neverStarted?: true;
}
const USER = "Stopped by user";
const SECRET = "made-up-argument";
const pastRun = (past: Past, index: number): OrchestrationV2Run => ({
  ...run(chat, index + 1, past.message),
  status: past.status,
  ...(past.neverStarted ? { startedAt: null } : {}),
});
const pastItems = (past: Past, index: number): ReadonlyArray<OrchestrationV2TurnItem> => {
  const r = pastRun(past, index);
  const item = (key: string, ordinal: number) => ({
    id: TurnItemId.make(`${r.id}:${key}`),
    threadId: chat,
    runId: r.id,
    nodeId: null,
    providerThreadId: context,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "interrupted" as const,
    title: SECRET,
    startedAt: at,
    completedAt: at,
    updatedAt: at,
  });
  return [
    ...(past.tools ?? []).map((name, n): OrchestrationV2TurnItem =>
      name === "Bash"
        ? { ...item(`tool:${n}`, n), type: "command_execution", input: SECRET, output: SECRET }
        : {
            ...item(`tool:${n}`, n),
            type: "dynamic_tool",
            toolName: name,
            input: { to: SECRET },
            output: SECRET,
          },
    ),
    ...(past.stop === undefined
      ? []
      : [{ ...item("stop", 99), type: "run_interrupt_request" as const, message: past.stop }]),
  ];
};
const superseded = (r: OrchestrationV2Run): OrchestrationV2RunAttempt => ({
  id: RunAttemptId.make(`${r.id}:attempt:1`),
  runId: r.id,
  attemptOrdinal: 1,
  rootNodeId: NodeId.make(`${r.id}:node:1`),
  providerInstanceId: instance,
  providerThreadId: context,
  providerTurnId: ProviderTurnId.make(`${r.id}:turn:1`),
  reason: "initial",
  status: "superseded",
  startedAt: at,
  completedAt: at,
});
const stopLines = (context: string | undefined) =>
  (context ?? "").split("\n").filter((line) => line.startsWith("The user stopped your last"));
const ONE =
  "The user stopped your last run before it finished, so your last answer may be cut off.";
const began = (tools: string) =>
  ` Tools that had begun: ${tools}. Each may have run in part or in full: look at what it did before you do it again.`;

const EMAIL: Withdrawn = { what: "an email", tool: "gmail_send", count: 1, others: false };
const withdrew = (named: string) =>
  `The user's stop also withdrew what still waited for their approval, so it did not happen: ${named}. Do not bring it up or ask again unless the user does.`;

it.effect.each<{
  readonly after: string;
  readonly past: ReadonlyArray<Past>;
  readonly line?: string;
  readonly withdrawn?: ReadonlyArray<Withdrawn>;
  readonly withdrew?: string;
  readonly bot?: Partial<BotRecord>;
  readonly restarted?: true;
}>([
  {
    after: "a stop before the first word",
    past: [{ status: "interrupted", stop: USER, neverStarted: true }],
    line: ONE,
  },
  {
    after: "a stop in the middle of a tool",
    past: [
      { status: "completed", tools: ["web_open"] },
      {
        status: "interrupted",
        stop: USER,
        tools: ["mcp__rejects__gmail_send", "Bash", "Bash", `Read /home/${SECRET}`],
      },
    ],
    line: ONE + began("gmail_send, shell command, another tool"),
  },
  {
    after: "a stop a server restart cut short",
    past: [{ status: "cancelled", stop: USER, tools: ["gmail_send"] }],
    line: ONE + began("gmail_send"),
  },
  {
    after: "two stops in a row",
    past: [
      { status: "interrupted", stop: USER, tools: ["gmail_send"] },
      { status: "interrupted", stop: USER, tools: ["gmail_draft", "gmail_send"] },
    ],
    line:
      "The user stopped your last 2 runs before they finished, so your last answers may be cut off." +
      began("gmail_send, gmail_draft"),
  },
  {
    after: "a stop, then a queued message the user took back",
    past: [
      { status: "interrupted", stop: USER, tools: ["gmail_send"] },
      { status: "cancelled", neverStarted: true },
    ],
    line: ONE + began("gmail_send"),
  },
  {
    after: "a stop, with a queued message still held",
    past: [
      { status: "interrupted", stop: USER },
      { status: "queued", neverStarted: true },
    ],
    line: ONE,
  },
  {
    after: "a stop, then an upkeep turn",
    past: [
      { status: "interrupted", stop: USER },
      { status: "completed", message: "bots:keepwarm:run:1:1" },
    ],
    line: ONE,
  },
  {
    after: "a stop, then a run the user rolled back",
    past: [{ status: "interrupted", stop: USER }, { status: "rolled_back" }],
    line: ONE,
  },
  {
    after: "a stop, then a run that had the line",
    past: [{ status: "interrupted", stop: USER, tools: ["gmail_send"] }, { status: "completed" }],
  },
  {
    after: "a stop, then a run a server restart ended",
    past: [{ status: "interrupted", stop: USER }, { status: "cancelled" }],
  },
  {
    after: "a stop, then a run a new message replaced",
    past: [
      { status: "interrupted", stop: USER },
      { status: "interrupted", stop: "Stopped to send a new message" },
    ],
  },
  { after: "a finished run", past: [{ status: "completed", tools: ["gmail_send"] }] },
  { after: "a stop that came after the run's end", past: [{ status: "completed", stop: USER }] },
  { after: "a run that failed by itself", past: [{ status: "failed", tools: ["gmail_send"] }] },
  {
    after: "a run a new message replaced",
    past: [{ status: "interrupted", stop: "Stopped to send a new message", tools: ["Bash"] }],
  },
  {
    after: "a run a server restart ended",
    past: [{ status: "cancelled", tools: ["gmail_send"] }],
  },
  {
    after: "a stop and then a cleared chat",
    past: [{ status: "interrupted", stop: USER, tools: ["gmail_send"] }],
    bot: { historyFrom: "2026-11-05T12:00:01Z" },
  },
  {
    after: "a stop, for a run restarted with a new message",
    past: [{ status: "interrupted", stop: USER, tools: ["gmail_send"] }],
    withdrawn: [EMAIL],
    restarted: true,
  },
  {
    after: "a stop that withdrew an email",
    past: [{ status: "interrupted", stop: USER, tools: ["Bash", "gmail_send"] }],
    withdrawn: [EMAIL],
    line: ONE + began("shell command"),
    withdrew: withdrew("an email (gmail_send)"),
  },
  {
    after: "a stop that withdrew all its run had begun",
    past: [{ status: "interrupted", stop: USER, tools: ["gmail_send", "tg_draft"] }],
    withdrawn: [
      { ...EMAIL, count: 2 },
      { what: "a Telegram reply", tool: "tg_draft", count: 1, others: false },
    ],
    line: ONE,
    withdrew: withdrew("an email (gmail_send, 2 of them), a Telegram reply (tg_draft)"),
  },
  {
    after: "a stop that withdrew one email of two, the other one confirmed before",
    past: [{ status: "interrupted", stop: USER, tools: ["gmail_send"] }],
    withdrawn: [{ ...EMAIL, others: true }],
    line: ONE + began("gmail_send"),
    withdrew: withdrew("an email (gmail_send; not the other one, which was already decided)"),
  },
  {
    after: "a stop too late to cut the last run off",
    past: [{ status: "completed", stop: USER, tools: ["gmail_send"] }],
    withdrawn: [EMAIL],
    withdrew: withdrew("an email (gmail_send)"),
  },
])("the chat turn after $after names what the user stopped once", (row) =>
  Effect.gen(function* () {
    const next = run(chat, row.past.length + 1);
    const turns = yield* botTurns(
      [typed("and now?")],
      {},
      { ...homelab, ...row.bot },
      [],
      {
        runs: [...row.past.map(pastRun), next],
        turnItems: row.past.flatMap(pastItems),
        attempts: row.restarted ? [superseded(next)] : [],
      },
      row.withdrawn,
    );
    const turnContext = yield* turns.forTurn({
      run: next,
      providerThreadId: context,
      message: "and now?",
    });
    assert.include(turnContext, "Now: ");
    assert.deepEqual(stopLines(turnContext), row.line === undefined ? [] : [row.line]);
    assert.deepEqual(
      (turnContext ?? "").split("\n").filter((line) => line.startsWith("The user's stop")),
      row.withdrew === undefined ? [] : [row.withdrew],
    );
    assert.notInclude(turnContext, SECRET);
  }).pipe(Effect.provide(layerMemory)),
);

it.effect("open cards are settled once at server start and again at each stop", () =>
  Effect.gen(function* () {
    const bots = yield* Store.BotStore;
    const settled = yield* Queue.unbounded<void>();
    const events = yield* Queue.unbounded<never>();
    const ready = yield* Deferred.make<void>();
    yield* Layer.build(
      Segments.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(Store.BotStore, bots),
            Layer.mock(RunCards)({ settle: Effect.asVoid(Queue.offer(settled, undefined)) }),
            Layer.mock(Lifecycle.ServerLifecycleEvents)({ awaitReady: Deferred.await(ready) }),
            Layer.mock(Threads.ThreadManagementService)({
              streamDomainEvents: Stream.fromQueue(events),
            }),
          ),
        ),
      ),
    );
    assert.isTrue(Option.isNone(yield* Queue.poll(settled)));
    yield* Deferred.succeed(ready, undefined);
    yield* Queue.take(settled);
    const [tool, stop] = pastItems({ status: "running", stop: USER, tools: ["Bash"] }, 0);
    for (const payload of [tool, stop])
      yield* Queue.offer(events, { type: "turn-item.updated", threadId: chat, payload } as never);
    yield* Queue.take(settled);
    assert.isTrue(Option.isNone(yield* Queue.poll(settled)));
  }).pipe(Effect.provide(base)),
);
