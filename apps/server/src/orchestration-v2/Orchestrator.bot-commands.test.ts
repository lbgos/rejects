import { assert, it } from "@effect/vitest";
import {
  type BotRecord,
  ChatAttachmentId,
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { AgentSandbox } from "@t3tools/shared/AgentScope";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as BotStore from "../bots/BotStore.ts";
import * as BotSwitch from "../bots/BotSwitch.ts";
import { makeStopBotWork } from "../bots/stopBotWork.ts";
import * as ServerConfig from "../config.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { dispatchCommandError } from "./UserFacingErrors.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for recorded messages"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "bot-commands" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

it.layer(layerTest)("bot commands", (it) => {
  it.effect("records a message outside any run once; resetting a fresh context is a no-op", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:bot-chat");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create"),
        threadId,
        projectId: ProjectId.make("project:bots"),
        title: "Homelab",
        modelSelection: { instanceId, model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      const record = {
        type: "message.record",
        commandId: CommandId.make("bots:wake-result:w1"),
        threadId,
        messageId: MessageId.make("bots:wake-result:w1"),
        text: "DOWN gpu-vm since 12:00",
        attachments: [
          {
            type: "file",
            id: ChatAttachmentId.make("report"),
            name: "report.csv",
            mimeType: "text/csv",
            sizeBytes: 28,
          },
        ],
      } as const;
      yield* orchestrator.dispatch(record);
      yield* orchestrator.dispatch({ ...record, commandId: CommandId.make("again") });
      yield* orchestrator.dispatch({
        type: "thread.context.reset",
        commandId: CommandId.make("reset"),
        threadId,
      });
      const records = yield* projections.getThreadRecords(threadId, [
        "messages",
        "turnItems",
        "providerThreads",
      ]);
      assert.deepEqual(records.providerThreads, []);
      assert.deepEqual(
        records.messages.map((m) => [m.role, m.runId, m.text]),
        [["assistant", null, "DOWN gpu-vm since 12:00"]],
      );
      assert.deepEqual(
        records.turnItems.map((item) => [
          item.type,
          item.runId,
          item.status,
          item.type === "assistant_message" ? item.attachments?.map((file) => file.name) : null,
        ]),
        [["assistant_message", null, "completed", ["report.csv"]]],
      );
    }),
  );

  it.effect("starts each bot sandbox's Codex threads in a session of their own", () => {
    const sandboxOf: Record<string, string> = {
      "thread:news-1": "news",
      "thread:news-2": "news",
      "thread:weather": "weather",
    };
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sessions: Record<string, string | null | undefined> = {};
      for (const name of ["thread:host", ...Object.keys(sandboxOf)]) {
        const threadId = ThreadId.make(name);
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create:${name}`),
          threadId,
          projectId: ProjectId.make("project:bots"),
          title: name,
          modelSelection: { instanceId, model: "gpt-5" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`send:${name}`),
          threadId,
          messageId: MessageId.make(`message:${name}`),
          text: "uname -s",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const records = yield* projections.getThreadRecords(threadId, ["providerThreads"]);
        sessions[name] = records.providerThreads[0]?.providerSessionId;
      }
      const shared = (sandbox?: string) =>
        IdAllocator.derive.providerSession({ providerInstanceId: instanceId, sandbox });
      assert.deepEqual(sessions, {
        "thread:host": shared(),
        "thread:news-1": shared("news"),
        "thread:news-2": shared("news"),
        "thread:weather": shared("weather"),
      });
    }).pipe(
      Effect.provideService(AgentSandbox, {
        ...AgentSandbox.defaultValue(),
        identity: (threadId) => Effect.succeed(Option.fromUndefinedOr(sandboxOf[threadId])),
      }),
    );
  });
});

const BOT = ThreadId.make("thread:bot");
const layerSwitch = BotSwitch.layer.pipe(
  Layer.provide(
    Layer.mock(BotStore.BotStore)({
      owner: (id) => Effect.succeed(id === BOT ? ({ threadId: BOT } as BotRecord) : undefined),
    }),
  ),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "bots-off-" })),
  Layer.provide(NodeServices.layer),
);

it.layer(layerTest.pipe(Layer.provideMerge(layerSwitch)))("bots switch", (it) => {
  it.effect("stops a bot and its children, refuses new turns, and leaves other threads alone", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const botSwitch = yield* BotSwitch.BotSwitch;
      const coding = ThreadId.make("thread:coding");
      const send = (
        threadId: ThreadId,
        id: string,
        queue = false,
        createdBy: "user" | "agent" = "user",
      ) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`send:${id}`),
          threadId,
          messageId: MessageId.make(`message:${id}`),
          text: id,
          attachments: [],
          dispatchMode: { type: queue ? "queue_after_active" : "start_immediately" },
          createdBy,
          creationSource: "web",
        });
      const runs = (threadId: ThreadId) =>
        Effect.map(orchestrator.getThreadProjection(threadId), (projection) =>
          projection.runs.map((run) => `${run.status}${run.queueHeld === true ? ":held" : ""}`),
        );
      for (const threadId of [BOT, coding])
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create:${threadId}`),
          threadId,
          projectId: ProjectId.make("project:switch"),
          title: threadId,
          modelSelection: { instanceId, model: "gpt-5" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
      yield* send(BOT, "working");
      yield* send(BOT, "waiting", true);
      yield* send(BOT, "from an agent", true, "agent");
      yield* send(coding, "coding");
      const parent = (yield* orchestrator.getThreadProjection(BOT)).runs[0]!;
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("delegate"),
        parentThreadId: BOT,
        parentRunId: parent.id,
        parentNodeId: parent.rootNodeId!,
        task: "child",
        modelSelection: { instanceId, model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        createdBy: "agent",
        creationSource: "mcp",
      });
      const child = (yield* orchestrator.getThreadProjection(BOT)).subagents[0]!.childThreadId!;

      const stopBotWork = yield* makeStopBotWork.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(BotStore.BotStore)({
              owner: (id) =>
                Effect.succeed(id === BOT ? ({ threadId: BOT } as BotRecord) : undefined),
            }),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              listActiveShellIndex: orchestrator.listActiveShellIndex,
              getShellSnapshot: orchestrator.getShellSnapshot,
              streamStoredEventsFrom: orchestrator.streamStoredEventsFrom,
              getThreadRecords: orchestrator.getThreadRecords,
              dispatch: orchestrator.dispatch,
            }),
          ),
        ),
      );
      const changedAt = "2026-12-23T14:00:00Z";
      const answer = yield* botSwitch.set(
        { enabled: false, revision: 1, changedAt },
        stopBotWork(),
      );
      assert.equal(answer.applied, true);
      assert.deepEqual(yield* runs(BOT), ["interrupted", "queued:held", "cancelled"]);
      assert.deepEqual(yield* runs(child), ["interrupted"]);
      assert.deepEqual(yield* runs(coding), ["starting"]);

      for (const refused of [
        send(BOT, "off"),
        send(child, "off child"),
        orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make("resume"),
          threadId: BOT,
        }),
      ]) {
        const error = yield* Effect.flip(refused);
        assert.equal(error._tag, "BotsOffError");
        const sent = dispatchCommandError(
          { type: "message.dispatch", commandId: CommandId.make("off") },
          error,
        );
        assert.deepEqual([sent.code, sent.message], ["bots_off", "Bots are off."]);
      }
      yield* send(coding, "more coding", true);

      yield* botSwitch.set({ enabled: true, revision: 2, changedAt }, Effect.void);
      assert.equal((yield* runs(BOT)).length, 3);
      // A refusal is not remembered: the same send works once bots are on.
      yield* send(BOT, "off");
      assert.equal((yield* runs(BOT)).at(-1), "starting");
    }),
  );
});
