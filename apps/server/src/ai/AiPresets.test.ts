import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  type AiConnection,
  type AiFamily,
  type AiModel,
  type AiModelChoice,
  type AiMoves,
  type BotModelTemplate,
  type BotRecord,
  type ModelSelection,
  type OrchestrationV2DomainEvent,
  ProjectId,
  ProviderInstanceId,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as BotStore from "../bots/BotStore.ts";
import * as ServerConfig from "../config.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as Providers from "../provider/ProviderRegistry.ts";
import { AiConnections } from "./AiConnections.ts";
import { AiPresets, layer as layerPresets } from "./AiPresets.ts";
import * as AiStore from "./AiStore.ts";
import { isNewerIn } from "./modelApi.ts";

const run = (connectionId: string, model: string, effort?: string): ModelSelection => ({
  instanceId: ProviderInstanceId.make(connectionId),
  model,
  ...(effort === undefined ? {} : { options: [{ id: "effort", value: effort }] }),
});
const bot = (
  id: string,
  modelSelection: ModelSelection,
  modelTemplate?: BotModelTemplate,
): BotRecord => ({
  threadId: ThreadId.make(id),
  projectId: ProjectId.make("bots"),
  name: id.replace("bot-", ""),
  persona: "Help.",
  modelSelection,
  ...(modelTemplate === undefined ? {} : { modelTemplate }),
  ...(modelTemplate === "lead" ? { workerModel: run("openrouter", "worker") } : {}),
  dailyTokenCap: 1000,
  createdAt: "2026-12-01T00:00:00.000Z",
  unread: false,
  lastNotification: null,
  notifiedAt: null,
});

const connection = (
  id: string,
  name: string,
  place: AiConnection["place"],
  uses: AiConnection["uses"],
): AiConnection => ({
  id,
  kind: place === "local" ? "server" : "key",
  name,
  place,
  placeStated: true,
  state: "ready",
  uses,
  usedBy: [],
});
const CONNECTIONS = [
  connection("chatgpt", "ChatGPT", "cloud", ["ask"]),
  connection("anthropic-key", "Anthropic", "cloud", ["bots", "ask", "sorting"]),
  connection("openrouter", "OpenRouter", "cloud", ["bots", "ask", "sorting"]),
  connection("workshop", "Workshop", "local", ["bots", "ask", "sorting", "private"]),
  connection("attic", "Attic", "local", ["bots", "ask", "sorting"]),
];
interface Offer {
  models: ReadonlyArray<AiModel>;
  families: ReadonlyArray<AiFamily>;
}
const opus = (version: string): AiModel => ({
  id: `claude-opus-${version.replace(".", "-")}`,
  name: `Opus ${version}`,
  efforts: ["low", "medium", "high", "max"],
});
const latestOpus = (version: string): AiFamily => ({
  family: "opus",
  name: "Latest Opus",
  modelId: opus(version).id,
  modelName: opus(version).name,
});
const offers = (): Record<string, Offer> => ({
  "anthropic-key": { models: [opus("5.6")], families: [latestOpus("5.6")] },
  attic: { models: [{ id: "elm-3b", name: "Elm 3B", efforts: [] }], families: [] },
  openrouter: {
    models: [{ id: "claude-haiku-5-5", name: "Haiku 5.5", efforts: ["low", "high"] }],
    families: [],
  },
  workshop: {
    models: [
      { id: "oak-27b", name: "Oak 27B", efforts: ["low", "medium", "high"] },
      { id: "oak-8b", name: "Oak 8B", efforts: ["low", "medium"] },
    ],
    families: [],
  },
});

/** The outside world of one engine: it outlives a restart. */
const makeWorld = Effect.gen(function* () {
  return {
    offers: offers(),
    providers: [] as ReadonlyArray<ServerProvider>,
    /** Where each connection leads. */
    servers: new Map<string, string>(),
    busy: new Set<string>(),
    /** Moves the engine may still make before it is cut off. */
    movesLeft: Number.POSITIVE_INFINITY,
    moved: yield* Queue.unbounded<{
      readonly id: string;
      readonly model: string;
      readonly offered: boolean;
    }>(),
    /** One entry each time the engine reads what Anthropic offers. */
    asked: yield* Queue.unbounded<void>(),
    events: yield* Queue.unbounded<OrchestrationV2DomainEvent>(),
    changes: yield* Queue.unbounded<void>(),
  };
});
type World = Effect.Success<typeof makeWorld>;

const start = (world: World) => {
  const layerConnections = Layer.effect(
    AiConnections,
    Effect.gen(function* () {
      const store = yield* AiStore.AiStore;
      const refuse = () => Effect.die("not used here");
      return AiConnections.of({
        state: Effect.map(store.file, (file) => ({ ...file, connections: CONNECTIONS })),
        models: ({ connectionId }) =>
          Effect.gen(function* () {
            if (connectionId === "anthropic-key") yield* Queue.offer(world.asked, undefined);
            return world.offers[connectionId] ?? { models: [], families: [] };
          }),
        test: refuse,
        save: refuse,
        remove: refuse,
        signIn: refuse,
        complete: refuse,
        open: refuse,
        privateTarget: refuse,
        servers: Effect.sync(() => world.servers),
        isNewer: () =>
          Effect.succeed(
            isNewerIn([
              { slug: opus("5.7").id },
              { slug: opus("5.6").id },
              { slug: opus("5.5").id },
            ]),
          ),
        changes: Stream.fromQueue(world.changes),
      });
    }),
  );
  const layerWorld = Layer.mergeAll(
    Layer.mock(Threads.ThreadManagementService)({
      getThreadShell: (id) =>
        Effect.sync(() => ({ activeRunId: world.busy.has(id) ? "run" : null }) as never),
      dispatch: (command) =>
        Effect.suspend(() => {
          if (command.type !== "thread.model-selection.set") return Effect.die(command.type);
          if (world.movesLeft <= 0) return Effect.die("cut off");
          world.movesLeft -= 1;
          const { instanceId, model } = command.modelSelection;
          return Queue.offer(world.moved, {
            id: command.threadId,
            model,
            offered: world.offers[instanceId]?.models.some(({ id }) => id === model) === true,
          }).pipe(Effect.as({} as never));
        }),
      streamDomainEvents: Stream.fromQueue(world.events),
    }),
    Layer.mock(Providers.ProviderRegistry)({
      getProviders: Effect.sync(() => world.providers),
    }),
  );
  return Layer.build(
    Layer.fresh(
      layerPresets.pipe(
        Layer.provide(layerWorld),
        Layer.provideMerge(layerConnections),
        Layer.provideMerge(Layer.mergeAll(AiStore.layer, BotStore.layer)),
      ),
    ),
  ).pipe(
    Effect.map((context) => ({
      presets: Context.get(context, AiPresets),
      bots: Context.get(context, BotStore.BotStore),
      file: Context.get(context, AiStore.AiStore).file,
      state: Context.get(context, AiConnections).state,
    })),
  );
};

const seedBots = (records: ReadonlyArray<BotRecord>) =>
  Effect.gen(function* () {
    const store = Context.get(yield* Layer.build(Layer.fresh(BotStore.layer)), BotStore.BotStore);
    yield* Effect.forEach(records, store.put);
  });
const stateFile = (name: string) =>
  Effect.gen(function* () {
    return (yield* Path.Path).join((yield* ServerConfig.ServerConfig).stateDir, name);
  });
const layerFiles = () =>
  ServerConfig.layerTest(process.cwd(), { prefix: "ai-presets-" }).pipe(
    Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
  );
const modelsOf = (engine: Effect.Success<ReturnType<typeof start>>) =>
  Effect.map(engine.bots.list, (list) =>
    Object.fromEntries(list.map((entry) => [entry.name, entry.modelSelection])),
  );

const HIGH = { connectionId: "anthropic-key", effort: "high" };
const SMART = {
  id: "smart",
  name: "Smart",
  choice: { ...HIGH, family: "opus" },
  modelId: "claude-opus-5-6",
  modelName: "Opus 5.6",
  fallbackId: null,
  unattended: true,
  bots: ["bot-main", "bot-research"],
};
const FAST = {
  id: "fast",
  name: "Fast",
  choice: { connectionId: "openrouter", model: "claude-haiku-5-5", effort: "low" },
  modelId: "claude-haiku-5-5",
  modelName: "Haiku 5.5",
  fallbackId: null,
  unattended: true,
  bots: ["bot-weather"],
};
const LOCAL = {
  id: "local",
  name: "Local",
  choice: { connectionId: "workshop", model: "oak-27b", effort: "high" },
  modelId: "oak-27b",
  modelName: "Oak 27B",
  fallbackId: null,
  unattended: false,
  bots: ["bot-reader"],
};
const NIGHT = {
  id: "night",
  name: "Night",
  choice: { connectionId: "workshop", model: "oak-8b" },
  modelId: "oak-8b",
  modelName: "Oak 8B",
  fallbackId: null,
  unattended: false,
  bots: [],
};
const OPS = {
  threadId: "bot-ops",
  choice: { ...HIGH, model: "claude-opus-5-6" },
  modelName: "Opus 5.6",
  unattended: true,
};
const USED_FOR = {
  newBots: "smart",
  sorting: "fast",
  nightly: "night",
  voice: "fast",
  private: "local",
};
const PRESETS = [SMART, FAST, LOCAL, NIGHT];
const runs = (entry: { readonly modelId: string; readonly choice: AiModelChoice }) =>
  run(entry.choice.connectionId, entry.modelId, entry.choice.effort);

/** The bots and presets the contract's fixtures start from, at revision 12. */
const seedFixture = Effect.gen(function* () {
  yield* seedBots([
    ...PRESETS.flatMap((preset) => preset.bots.map((id) => bot(id, runs(preset)))),
    bot("bot-ops", runs(SMART)),
  ]);
  const fs = yield* FileSystem.FileSystem;
  yield* fs.writeFileString(
    yield* stateFile("ai.json"),
    JSON.stringify({
      revision: 12,
      connections: [],
      presets: PRESETS.map((preset) => ({ ...preset, selection: runs(preset) })),
      ownModel: [{ ...OPS, selection: runs(SMART) }],
      usedFor: USED_FOR,
      speak: null,
      realtime: null,
      presetsImported: true,
    }),
  );
});

type Presets = Effect.Success<ReturnType<typeof start>>["presets"];
type Expected = {
  readonly presets?: ReadonlyArray<unknown>;
  readonly ownModel?: ReadonlyArray<unknown>;
  readonly usedFor?: object;
  readonly moves?: AiMoves;
  /** Unset: 13. */
  readonly revision?: number;
};
const oak8 = {
  revision: 12,
  id: "local",
  name: "Local",
  choice: { connectionId: "workshop", model: "oak-8b", effort: "high" },
  fallbackId: null,
};
const oakMoves = {
  bots: 1,
  from: "Oak 27B",
  to: "Oak 8B",
  effortFrom: "high",
  effortTo: "medium",
};
const research = {
  threadId: "bot-research",
  choice: { connectionId: "workshop", model: "oak-27b", effort: "high" },
  modelName: "Oak 27B",
  unattended: false,
};

const FIXTURES: ReadonlyArray<
  readonly [
    name: string,
    call: (presets: Presets) => Effect.Effect<unknown, { readonly message: string }>,
    expected: Expected | string,
  ]
> = [
  [
    "ask first what would move",
    (p) => p.save({ ...oak8, dryRun: true }),
    { revision: 12, moves: oakMoves },
  ],
  [
    "saved, effort takes the nearest level",
    (p) => p.save(oak8),
    {
      moves: oakMoves,
      presets: [
        SMART,
        FAST,
        {
          ...LOCAL,
          choice: { ...oak8.choice, effort: "medium" },
          modelId: "oak-8b",
          modelName: "Oak 8B",
        },
        NIGHT,
      ],
    },
  ],
  [
    "new preset that follows the newest Opus",
    (p) =>
      p.save({
        revision: 12,
        name: "Careful",
        choice: { ...HIGH, family: "opus" },
        fallbackId: null,
        unattended: false,
      }),
    {
      moves: { bots: 0 },
      presets: [
        ...PRESETS,
        { ...SMART, id: "careful", name: "Careful", unattended: false, bots: [] },
      ],
    },
  ],
  ["same name", (p) => p.save({ ...oak8, name: "Fast" }), "There is already one called Fast."],
  [
    "itself",
    (p) => p.save({ ...oak8, fallbackId: "local" }),
    "A preset can't fall back to itself.",
  ],
  [
    "a fallback before anything holds its actions",
    (p) => p.save({ ...oak8, fallbackId: "fast" }),
    "A preset can't fall back to itself.",
  ],
  [
    "ChatGPT",
    (p) => p.save({ ...oak8, choice: { connectionId: "chatgpt", model: "pine-large" } }),
    "ChatGPT can't run bots yet.",
  ],
  [
    "changed elsewhere",
    (p) => p.save({ ...oak8, revision: 11 }),
    "This was changed on another device. Look again, then save.",
  ],
  [
    "model unavailable",
    (p) => p.save({ ...oak8, choice: { connectionId: "workshop", model: "oak-70b" } }),
    "oak-70b is not available on Workshop.",
  ],
  ["unknown preset", (p) => p.save({ ...oak8, id: "gone" }), "This no longer exists."],
  ["removed", (p) => p.remove({ revision: 12, id: "careful" }), "This no longer exists."],
  [
    "a job uses it",
    (p) => p.remove({ revision: 12, id: "night" }),
    "Still used by Nightly memory. Change that first.",
  ],
  [
    "bots and jobs use it",
    (p) => p.remove({ revision: 12, id: "smart" }),
    "Still used by main, research, New bots. Change that first.",
  ],
  [
    "sorting",
    (p) => p.setUsedFor({ revision: 12, job: "sorting", presetId: "smart" }),
    { usedFor: { ...USED_FOR, sorting: "smart" } },
  ],
  [
    "nightly back to the same as Main",
    (p) => p.setUsedFor({ revision: 12, job: "nightly", presetId: null }),
    { usedFor: { ...USED_FOR, nightly: null } },
  ],
  [
    "a cloud preset for private chat",
    (p) => p.setUsedFor({ revision: 12, job: "private", presetId: "fast" }),
    "Choose a model on your own hardware.",
  ],
  [
    "Use Smart",
    (p) => p.setBotModel({ revision: 12, threadId: "bot-ops", presetId: "smart" }),
    {
      presets: [{ ...SMART, bots: [...SMART.bots, "bot-ops"] }, FAST, LOCAL, NIGHT],
      ownModel: [],
    },
  ],
  [
    "own model",
    (p) =>
      p.setBotModel({
        revision: 12,
        threadId: "bot-research",
        presetId: null,
        choice: research.choice,
        unattended: false,
      }),
    {
      presets: [{ ...SMART, bots: ["bot-main"] }, FAST, LOCAL, NIGHT],
      ownModel: [OPS, research],
    },
  ],
  [
    "unknown bot",
    (p) => p.setBotModel({ revision: 12, threadId: "bot-gone", presetId: "smart" }),
    "This no longer exists.",
  ],
];

const plain = (entries: ReadonlyArray<object>) =>
  entries.map((entry) =>
    Object.fromEntries(Object.entries(entry).filter(([key]) => key !== "selection")),
  );

describe("AiPresets", () => {
  it.effect.each(FIXTURES)("contract: %s", ([, call, expected]) =>
    Effect.gen(function* () {
      yield* seedFixture;
      const engine = yield* start(yield* makeWorld);
      const before = yield* modelsOf(engine);
      const answer = yield* Effect.result(call(engine.presets));

      if (typeof expected === "string") {
        assert.strictEqual(answer._tag === "Failure" ? answer.failure.message : "", expected);
        assert.strictEqual((yield* engine.file).revision, 12);
        assert.deepStrictEqual(yield* modelsOf(engine), before);
        return;
      }
      assert.strictEqual(answer._tag, "Success");
      const file = yield* engine.file;
      assert.strictEqual(file.revision, expected.revision ?? 13);
      assert.deepStrictEqual(plain(file.presets), expected.presets ?? PRESETS);
      assert.deepStrictEqual(plain(file.ownModel), expected.ownModel ?? [OPS]);
      assert.deepStrictEqual({ ...file.usedFor }, expected.usedFor ?? USED_FOR);
      if (expected.moves !== undefined && answer._tag === "Success")
        assert.deepStrictEqual((answer.success as { moves: AiMoves }).moves, expected.moves);
      // Every bot runs on what the file says it does.
      const models = yield* modelsOf(engine);
      for (const preset of file.presets)
        for (const id of preset.bots)
          assert.deepStrictEqual(models[id.replace("bot-", "")], preset.selection);
      for (const own of file.ownModel)
        assert.deepStrictEqual(models[own.threadId.replace("bot-", "")], own.selection);
    }).pipe(Effect.scoped, Effect.provide(layerFiles())),
  );

  it.effect("private chat takes no preset on a server that has no chat completions", () =>
    Effect.gen(function* () {
      yield* seedFixture;
      const { presets } = yield* start(yield* makeWorld);
      const choice = { connectionId: "attic", model: "elm-3b" };
      yield* presets.save({ revision: 12, name: "Attic", choice, fallbackId: null });
      const refused = yield* Effect.flip(
        presets.setUsedFor({ revision: 13, job: "private", presetId: "attic" }),
      );
      assert.strictEqual(refused.message, "Choose a model on your own hardware.");
    }).pipe(Effect.scoped, Effect.provide(layerFiles())),
  );

  it.effect("takes over the bots there are once, without changing any of them", () =>
    Effect.gen(function* () {
      const today = run("anthropic-key", "claude-opus-5-6", "high");
      const cheap = run("openrouter", "deepseek-v4.1-flash");
      yield* seedBots([
        bot("bot-main", today, "opus"),
        bot("bot-research", today, "opus"),
        bot("bot-easy", run("anthropic-key", "claude-opus-5-6", "low"), "opus"),
        bot("bot-older", run("anthropic-key", "claude-opus-5-5", "high"), "opus"),
        bot("bot-hand", today),
        bot("bot-lead", today, "lead"),
        bot("bot-weather", cheap, "light"),
      ]);
      const fs = yield* FileSystem.FileSystem;
      const botsFile = yield* stateFile("bots.json");
      const before = yield* fs.readFileString(botsFile);
      const world = yield* makeWorld;
      world.servers.set("anthropic-key", "https://api.anthropic.com:443");
      const engine = yield* start(world);

      const { presets, ownModel, usedFor, revision } = yield* engine.file;
      assert.deepStrictEqual(
        [...presets, ...ownModel].map(({ unattendedServer }) => unattendedServer),
        [
          "https://api.anthropic.com:443",
          undefined,
          ...ownModel.map(() => "https://api.anthropic.com:443"),
        ],
      );
      assert.deepStrictEqual(
        presets.map(({ name, choice, unattended, bots }) => [name, choice, unattended, bots]),
        [
          ["Smart", { ...HIGH, model: "claude-opus-5-6" }, true, ["bot-main", "bot-research"]],
          [
            "Fast",
            { connectionId: "openrouter", model: "deepseek-v4.1-flash" },
            true,
            ["bot-weather"],
          ],
        ],
      );
      assert.deepStrictEqual(
        ownModel.map((own) => own.threadId),
        ["bot-easy", "bot-older", "bot-hand", "bot-lead"],
      );
      assert.deepStrictEqual(new Set(Object.values(usedFor)), new Set([null]));

      yield* start(world);
      assert.strictEqual((yield* engine.file).revision, revision);
      assert.strictEqual(yield* fs.readFileString(botsFile), before);
      assert.strictEqual(yield* Queue.size(world.moved), 0);
    }).pipe(Effect.scoped, Effect.provide(layerFiles())),
  );

  it.effect("a preset saved again stays unattended until its connection leads elsewhere", () =>
    Effect.gen(function* () {
      yield* seedFixture;
      const world = yield* makeWorld;
      const { presets, file } = yield* start(world);
      const { id, name, choice } = SMART;
      const save = Effect.fn("save")(function* (allowed: { readonly unattended?: boolean }) {
        const { revision } = yield* file;
        yield* presets.save({ revision, id, name, choice, fallbackId: null, ...allowed });
        const { unattended, unattendedServer } = (yield* file).presets[0]!;
        return [unattended, unattendedServer];
      });
      assert.deepStrictEqual(yield* save({}), [true, undefined]);
      world.servers.set("anthropic-key", "https://gate.example:443");
      assert.deepStrictEqual(yield* save({}), [false, undefined]);
      assert.deepStrictEqual(yield* save({ unattended: true }), [true, "https://gate.example:443"]);
      // The choice it has is taken whatever the list says now.
      world.offers["anthropic-key"] = { models: [opus("5.5")], families: [] };
      assert.deepStrictEqual(yield* save({}), [true, "https://gate.example:443"]);
    }).pipe(Effect.scoped, Effect.provide(layerFiles())),
  );

  it.effect("a new preset takes a model a preset or a bot already has, listed or not", () =>
    Effect.gen(function* () {
      yield* seedFixture;
      const world = yield* makeWorld;
      world.offers.openrouter = { models: [], families: [] };
      const { presets, bots, file } = yield* start(world);
      yield* bots.put(bot("bot-big", run("openrouter", "oak-70b", "high")));
      const save = Effect.fn("save")(function* (name: string, model: string, effort: string) {
        const { revision } = yield* file;
        const choice = { connectionId: "openrouter", model, effort };
        yield* presets.save({ revision, name, choice, fallbackId: null });
        return (yield* file).presets.at(-1)!.choice.effort;
      });
      // A preset has the first, a bot the second; a level nobody uses there is left out.
      assert.strictEqual(yield* save("Quick", "claude-haiku-5-5", "low"), "low");
      assert.strictEqual(yield* save("Big", "oak-70b", "high"), "high");
      assert.strictEqual(yield* save("Bare", "oak-70b", "max"), undefined);
      const refused = yield* Effect.flip(save("Fir", "fir-3", "low"));
      assert.strictEqual(refused.message, "fir-3 is not available on OpenRouter.");
    }).pipe(Effect.scoped, Effect.provide(layerFiles())),
  );

  it.effect("a start finishes a move that was cut off", () =>
    Effect.gen(function* () {
      const old = run("anthropic-key", "claude-opus-5-6");
      yield* seedBots(Array.from({ length: 12 }, (_, i) => bot(`bot-${i}`, old, "opus")));
      const world = yield* makeWorld;
      const cut = yield* start(world);
      world.movesLeft = 5;
      yield* cut.presets.save({
        revision: 1,
        id: "smart",
        name: "Smart",
        choice: { connectionId: "workshop", model: "oak-27b" },
        fallbackId: null,
      });
      const count = (models: Record<string, ModelSelection>) =>
        Object.values(models).filter(({ model }) => model === "oak-27b").length;
      assert.strictEqual(count(yield* modelsOf(cut)), 5);

      world.movesLeft = Number.POSITIVE_INFINITY;
      assert.strictEqual(count(yield* modelsOf(yield* start(world))), 12);
    }).pipe(Effect.scoped, Effect.provide(layerFiles())),
  );

  it.effect("a start keeps a model changed by hand meanwhile, also the one before the move", () =>
    Effect.gen(function* () {
      yield* seedFixture;
      const world = yield* makeWorld;
      const before = yield* start(world);
      world.busy.add("bot-research");
      const toOak = (model: string, revision: number) =>
        before.presets.save({
          revision,
          id: "smart",
          name: "Smart",
          choice: { connectionId: "workshop", model },
          fallbackId: null,
        });
      yield* toOak("oak-27b", 12);
      yield* toOak("oak-8b", 13);
      // An older version runs now and knows only the bot's own record.
      yield* before.bots.edit(ThreadId.make("bot-main"), (current) => ({
        ...current,
        modelSelection: run("workshop", "oak-27b"),
      }));
      world.busy.clear();

      const engine = yield* start(world);
      const { presets, ownModel, moving } = yield* engine.file;
      assert.deepStrictEqual(presets[0]?.bots, ["bot-research"]);
      assert.deepStrictEqual(
        ownModel.map((own) => [own.threadId, own.unattended]),
        [
          ["bot-ops", true],
          ["bot-main", false],
        ],
      );
      const models = yield* modelsOf(engine);
      assert.deepStrictEqual(models.main, run("workshop", "oak-27b"));
      assert.deepStrictEqual(models.research, runs(NIGHT));
      assert.isUndefined(moving);
    }).pipe(Effect.scoped, Effect.provide(layerFiles())),
  );

  it.effect("Latest only moves on to a newer model that is on offer; a pinned one stays", () =>
    Effect.gen(function* () {
      yield* seedFixture;
      const world = yield* makeWorld;
      const engine = yield* start(world);
      const anthropic = world.offers["anthropic-key"]!;

      yield* Queue.take(world.asked);
      anthropic.families = [latestOpus("5.7")];
      // Changes are handled one by one, so the second is read only after the first is done with.
      for (const _announced of [1, 2]) {
        yield* Queue.offer(world.changes, undefined);
        yield* Queue.take(world.asked);
      }

      anthropic.models = [opus("5.6"), opus("5.7")];
      yield* Queue.offer(world.changes, undefined);
      assert.deepStrictEqual(
        [yield* Queue.take(world.moved), yield* Queue.take(world.moved)],
        [
          { id: "bot-main", model: "claude-opus-5-7", offered: true },
          { id: "bot-research", model: "claude-opus-5-7", offered: true },
        ],
      );
      const { presets } = yield* engine.file;
      assert.deepStrictEqual(
        presets.map(({ modelName }) => modelName),
        ["Opus 5.7", "Haiku 5.5", "Oak 27B", "Oak 8B"],
      );

      // The newest is off the list for a while and comes back: nobody moves.
      yield* Queue.clear(world.asked);
      const both = { ...anthropic };
      for (const list of [
        { models: [opus("5.5"), opus("5.6")], families: [latestOpus("5.6")] },
        both,
      ]) {
        Object.assign(anthropic, list);
        for (const _announced of [1, 2]) {
          yield* Queue.offer(world.changes, undefined);
          yield* Queue.take(world.asked);
        }
        assert.strictEqual(yield* Queue.size(world.moved), 0);
        assert.strictEqual((yield* engine.file).presets[0]?.modelName, "Opus 5.7");
      }
    }).pipe(Effect.scoped, Effect.provide(layerFiles())),
  );

  it.effect("a bot in the middle of a turn moves when the turn ends", () =>
    Effect.gen(function* () {
      yield* seedFixture;
      const world = yield* makeWorld;
      const engine = yield* start(world);
      world.busy.add("bot-reader");
      yield* engine.presets.save(oak8);
      assert.deepStrictEqual((yield* modelsOf(engine)).reader, runs(LOCAL));

      world.busy.clear();
      yield* Queue.offer(world.events, {
        type: "run.updated",
        threadId: "bot-reader",
        payload: { status: "completed" },
      } as never);
      assert.deepStrictEqual(yield* Queue.take(world.moved), {
        id: "bot-reader",
        model: "oak-8b",
        offered: true,
      });
    }).pipe(Effect.scoped, Effect.provide(layerFiles())),
  );

  it.effect("a new bot joins the preset for new bots or its template's, never a lead", () =>
    Effect.gen(function* () {
      yield* seedFixture;
      const engine = yield* start(yield* makeWorld);
      const made = [
        [bot("bot-a", runs(SMART)), "smart"],
        [bot("bot-b", runs(FAST), "light"), "fast"],
        [bot("bot-c", runs(FAST)), undefined],
        [bot("bot-d", runs(SMART), "lead"), undefined],
      ] as const;
      for (const [record, preset] of made) {
        yield* engine.bots.put(record);
        yield* engine.presets.created(record);
        assert.strictEqual((yield* engine.presets.of(record.threadId))?.id, preset);
      }
      yield* engine.presets.forget(ThreadId.make("bot-a"));
      const { presets, ownModel } = yield* engine.file;
      assert.deepStrictEqual(presets[0]?.bots, SMART.bots);
      assert.deepStrictEqual(
        ownModel.map((own) => own.threadId),
        ["bot-ops", "bot-c", "bot-d"],
      );
    }).pipe(Effect.scoped, Effect.provide(layerFiles())),
  );

  it.effect.each([
    { edit: "the same model", input: { modelSelection: runs(SMART) }, on: "smart" },
    {
      edit: "the same template, filled in by the page",
      input: { modelSelection: run("openrouter", "other"), modelTemplate: "opus" as const },
      on: "smart",
    },
    { edit: "another model", input: { modelSelection: runs(FAST) }, on: undefined },
    { edit: "another effort", input: { modelSelection: { ...runs(SMART), options: [] } } },
  ])("an old app saves a bot with $edit", ({ input, on }) =>
    Effect.gen(function* () {
      yield* seedFixture;
      const world = yield* makeWorld;
      const haiku = { slug: "claude-haiku-5-5", name: "Claude Haiku 5.5" };
      world.providers = [{ instanceId: "openrouter", models: [haiku] }] as never;
      const engine = yield* start(world);
      const main = ThreadId.make("bot-main");
      yield* engine.bots.edit(main, (current) => ({ ...current, modelTemplate: "opus" }));
      const saved = yield* engine.presets.handEdit(main, input, (modelSelection) =>
        engine.bots.edit(main, (current) => ({ ...current, modelSelection })),
      );
      assert.strictEqual((yield* engine.presets.of(main))?.id, on);
      assert.deepStrictEqual(
        saved.modelSelection,
        on === undefined ? input.modelSelection : runs(SMART),
      );
      const own = (yield* engine.file).ownModel.find((entry) => entry.threadId === main);
      assert.strictEqual(own?.unattended, on === undefined ? false : undefined);
      // The name its connection gives it, so nothing has to correct it afterwards.
      if (input.modelSelection.model === haiku.slug)
        assert.strictEqual(own?.modelName, "Haiku 5.5");
    }).pipe(Effect.scoped, Effect.provide(layerFiles())),
  );
});
