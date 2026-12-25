import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  type AuthEnvironmentScope,
  type BotInput,
  type OrchestrationV2ServerCommand,
  ProjectId,
  ProviderInstanceId,
  type ServerProvider,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { AiConnections } from "../ai/AiConnections.ts";
import { AiPresets, layer as layerPresets } from "../ai/AiPresets.ts";
import * as AiStore from "../ai/AiStore.ts";
import * as Config from "../config.ts";
import * as Launch from "../orchestration-v2/ThreadLaunchService.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as Projects from "../project/ProjectService.ts";
import * as Providers from "../provider/ProviderRegistry.ts";
import * as Tasks from "../scheduledTasks/ScheduledTaskService.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as Computer from "./BotComputer.ts";
import * as Memory from "./BotMemoryStore.ts";
import * as Sandbox from "./BotSandbox.ts";
import * as Service from "./BotService.ts";
import * as Store from "./BotStore.ts";
import { STEWARD_THREAD_ID } from "./steward.ts";

const provider = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  driver: "claudeAgent",
  enabled: true,
  models: [{ slug: "claude-sonnet-5-5", isCustom: false }],
} as unknown as ServerProvider;

/** What the presets choose from: more than the provider list above has. */
const layerConnections = Layer.mock(AiConnections)({
  servers: Effect.succeed(new Map()),
  state: Effect.succeed({
    connections: [{ id: "claudeAgent", name: "Claude", uses: ["bots"] }],
  } as never),
  changes: Stream.empty,
  models: () =>
    Effect.succeed({
      models: ["claude-sonnet-5-5", "claude-opus-5-6"].map((id) => ({ id, name: id, efforts: [] })),
      families: [],
    }),
});

const setup = () => {
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  const launched: Array<ThreadId | undefined> = [];
  const layer = Service.layer.pipe(
    Layer.provideMerge(layerPresets),
    Layer.provide(layerConnections),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(Memory.BotMemoryStore)({}),
        Layer.mock(Projects.ProjectService)({
          bootstrap: () => Effect.succeed({ project: { id: ProjectId.make("bots") } } as never),
        }),
        Layer.mock(Launch.ThreadLaunchService)({
          launch: (input) =>
            Effect.sync(() => {
              launched.push(input.threadId);
              return { threadId: input.threadId } as never;
            }),
        }),
        Layer.mock(Threads.ThreadManagementService)({
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command);
              return {} as never;
            }),
          getThreadShell: () => Effect.succeed({ activeRunId: null } as never),
          streamDomainEvents: Stream.empty,
        }),
        Layer.mock(Providers.ProviderRegistry)({
          getProviders: Effect.succeed([provider]),
        }),
        Layer.mock(Tasks.ScheduledTaskService)({
          list: () => Effect.succeed({ tasks: [] } as never),
          upsert: () => Effect.succeed({} as never),
        }),
        Layer.mock(Computer.BotComputer)({}),
        Layer.mock(Sandbox.BotSandbox)({}),
        Layer.mock(TextGeneration.TextGeneration)({}),
      ),
    ),
    Layer.provideMerge(Layer.merge(Store.layer, AiStore.layer)),
    Layer.provideMerge(Config.layerTest(process.cwd(), { prefix: "bot-service-" })),
    Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
  );
  return { layer, dispatched, launched };
};

const input: BotInput = {
  name: "Research",
  persona: "Look things up.",
  description: "Looks things up.",
  starters: ["What changed today?"],
  modelSelection: {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-sonnet-5-5",
  },
  dailyTokenCap: 1000,
};

it.effect("create ignores extra arguments and creates a new user bot", () => {
  const { layer, dispatched, launched } = setup();
  return Effect.gen(function* () {
    const service = yield* Service.BotService;
    const store = yield* Store.BotStore;
    // A point-free caller can pass more arguments, as `routeWithScopes` passes scopes.
    const create: (
      input: BotInput,
      scopes: ReadonlyArray<AuthEnvironmentScope>,
    ) => ReturnType<typeof service.create> = service.create;

    const bot = yield* create(input, ["orchestration:read", "orchestration:operate"]);

    assert.notStrictEqual(bot.threadId, STEWARD_THREAD_ID);
    assert.deepStrictEqual(launched, [bot.threadId]);
    assert.deepStrictEqual(
      dispatched.filter((command) => command.type === "thread.create").map((c) => c.threadId),
      [STEWARD_THREAD_ID],
    );
    assert.strictEqual((yield* store.get(bot.threadId))?.name, "Research");
    assert.notStrictEqual((yield* store.get(STEWARD_THREAD_ID))?.name, "Research");
  }).pipe(Effect.provide(layer));
});

it.effect("an edit without a model leaves the bot on its preset, on the model that has now", () =>
  Effect.gen(function* () {
    const service = yield* Service.BotService;
    const presets = yield* AiPresets;
    const revision = Effect.map((yield* AiStore.AiStore).file, (file) => file.revision);
    const { threadId } = yield* service.create(input);
    const smart = (model: string) =>
      Effect.flatMap(revision, (current) =>
        presets.save({
          revision: current,
          ...(model === "claude-opus-5-6" ? { id: "smart" } : {}),
          name: "Smart",
          choice: { connectionId: "claudeAgent", model },
          fallbackId: null,
        }),
      );
    yield* smart("claude-sonnet-5-5");
    yield* presets.setBotModel({ revision: yield* revision, threadId, presetId: "smart" });
    yield* smart("claude-opus-5-6");

    const { modelSelection: _model, ...words } = input;
    const saved = yield* service.update({ ...words, threadId, name: "Library" });

    assert.strictEqual(saved.name, "Library");
    assert.strictEqual(saved.modelSelection.model, "claude-opus-5-6");
    assert.deepStrictEqual((yield* presets.of(threadId))?.bots, [threadId]);
  }).pipe(Effect.provide(setup().layer)),
);
