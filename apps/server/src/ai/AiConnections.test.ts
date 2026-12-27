import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  AiConnectionSaveAnswer,
  type AiConnectionSaveRequest,
  type AiJob,
  AiState,
  type BotSummary,
  ProviderDriverKind,
  ProviderInstanceId,
  SecretProviderId,
  type ServerProvider,
  type ServerSettingsPatch,
  ThreadId,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClientRequest } from "effect/http";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { claudeUpstream } from "../bots/BotModelProxy.ts";
import { BotSandbox } from "../bots/BotSandbox.ts";
import * as BotStore from "../bots/BotStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import { HostLookup } from "./address.ts";
import * as AiConnections from "./AiConnections.ts";
import * as AiStore from "./AiStore.ts";
import { makeClaudeKeyCheck } from "./claudeKeys.ts";
import * as KeyServers from "./KeyServers.ts";
import { resolveChoice } from "./modelChoice.ts";
import { fakeServer } from "./testing.ts";

const KEY = "not-a-real-key-4c2e";
const OTHER_KEY = "not-a-real-key-77aa";
const encodeState = Schema.encodeSync(AiState);
const encodeSaved = Schema.encodeSync(AiConnectionSaveAnswer);
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const bot = (name: string, instanceId: string, model = "oak-27b") =>
  ({
    threadId: ThreadId.make(`bot-${name}`),
    name,
    modelSelection: { instanceId: ProviderInstanceId.make(instanceId), model },
  }) as BotSummary;
const signedIn = (instanceId: string, driver: string) =>
  ({
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    models: [],
  }) as unknown as ServerProvider;

interface World {
  readonly environment?: Record<string, string>;
  /** What a vault holds; the names read from it are kept in `reads`. */
  readonly vault?: { readonly secrets: Record<string, string>; readonly reads: Array<string> };
  readonly bots?: ReadonlyArray<BotSummary>;
  readonly providers?: ReadonlyArray<ServerProvider>;
}

/** The parts that survive a restart; `start` builds the rest again on top of them. */
const layerDisk = SqlitePersistence.layerMemory.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "ai-connections-" })),
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);

const start = Effect.fn("start")(function* ({
  bots = [],
  providers = [],
  environment = {},
  vault = { secrets: {}, reads: [] },
}: World = {}) {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const keyServers = KeyServers.layer.pipe(Layer.provide(ServerSecretStore.layer));
  const built = yield* Layer.build(
    Layer.fresh(
      Layer.mergeAll(AiConnections.layerWithoutSecrets, TextGenerators.layer).pipe(
        Layer.provideMerge(
          ServerSettings.layer.pipe(
            Layer.provide(ServerSecretStore.layer),
            Layer.provideMerge(ManagedPolicy.layerTest()),
          ),
        ),
        Layer.provide([
          Layer.mock(BotStore.BotStore)({ list: Effect.succeed(bots) }),
          Layer.mock(BotSandbox)({ enabled: Effect.succeed(true) }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed(providers),
            refreshInstance: () => Effect.succeed(providers),
            streamChanges: Stream.make(providers),
          }),
          Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
            getInstance: () => Effect.undefined,
          }),
          ModelManifest.layerTest,
          Layer.mock(SecretResolver.SecretResolver)({
            read: (references) =>
              Effect.sync(() =>
                references.map(({ reference }) => {
                  vault.reads.push(reference);
                  return vault.secrets[reference];
                }),
              ),
          }),
        ]),
        Layer.provideMerge(Layer.merge(AiStore.layer, keyServers)),
        Layer.provide([
          Layer.succeed(HostProcess.Environment, environment),
          Layer.succeed(HostProcess.HomeDirectory, stateDir),
        ]),
      ),
    ),
  );
  const ai = Context.get(built, AiConnections.AiConnections);
  const save = (request: Omit<AiConnectionSaveRequest, "revision">) =>
    ai.state.pipe(
      Effect.flatMap(({ revision }) => ai.save({ revision, ...request })),
      Effect.tap((saved) => Effect.sync(() => encodeSaved(saved))),
    );
  return {
    ai,
    save,
    settings: Context.get(built, ServerSettings.ServerSettingsService),
    generators: Context.get(built, TextGenerators.TextGenerators),
    keys: Context.get(built, KeyServers.KeyServers),
    store: Context.get(built, AiStore.AiStore),
    /** The state as the hub gets it, with one connection picked out. */
    connection: (id: string) =>
      ai.state.pipe(
        Effect.map((state) => encodeState(state).connections.find((entry) => entry.id === id)),
      ),
  };
});

const codeOf = <A, R>(effect: Effect.Effect<A, { readonly _tag: string }, R>) =>
  Effect.flip(effect).pipe(
    Effect.map((error) => ("code" in error ? String(error.code) : error._tag)),
  );

const stateFile = (name: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    return path.join((yield* ServerConfig.ServerConfig).stateDir, name);
  });

const sentKeys = (server: { readonly requests: ReadonlyArray<{ readonly headers: object }> }) =>
  JSON.stringify(server.requests).match(/not-a-real-key-[0-9a-f]+/g) ?? [];

/** What each host name leads to; a test can change its own copy while it runs. */
type Names = Record<string, ReadonlyArray<string>>;
const run =
  (names: Names) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(HostLookup, (host) => Effect.succeed(names[host] ?? [])),
      Effect.scoped,
      Effect.provide(layerDisk),
    );
const local: Names = { "gate.example": ["127.0.0.1"], "moved.example": ["127.0.0.1"] };

describe("AiConnections", () => {
  it.live("a key never reaches another server, however the address moves", () =>
    Effect.gen(function* () {
      const gate = yield* fakeServer({ key: KEY, routes: ["/v1/chat/completions"] });
      const moved = yield* fakeServer({ key: undefined, routes: ["/v1/chat/completions"] });
      const fs = yield* FileSystem.FileSystem;
      const choice = { connectionId: "gate", model: "oak-27b" };
      const question = { choice, system: "", text: "Hello", json: false, timeoutMs: 5000 };

      const first = yield* start();
      const added = yield* first.save({
        kind: "key",
        service: "custom",
        name: "Gate",
        address: gate.at("gate.example"),
        key: KEY,
        ownHardware: true,
      });
      assert.deepInclude(added.state.connections[0], {
        id: "gate",
        state: "ready",
        place: "local",
        uses: ["ask", "sorting", "private"],
      });
      assert.strictEqual((yield* first.ai.complete(question)).text, "The one named tank.");

      // Test: another host, port or scheme.
      assert.deepInclude(
        yield* first.ai.test({ connectionId: "gate", address: moved.at("gate.example") }),
        { keyState: "left_out", placeFixed: false },
      );
      // The same server under another path keeps it.
      assert.strictEqual((yield* first.ai.test({ connectionId: "gate" })).keyState, "accepted");

      // The engine's own page: the address moves and the key stays behind a marker.
      const id = ProviderInstanceId.make("gate");
      const generator = (yield* first.settings.getSettings).textGenerators[id]!;
      const page = (baseUrl: string, apiKey: string): ServerSettingsPatch => ({
        textGenerators: { [id]: { ...generator, baseUrl, apiKey } },
      });
      yield* first.settings.updateSettings(page(`${moved.at("moved.example")}/v1`, "••••••"));
      assert.strictEqual(yield* codeOf(first.ai.complete(question)), "key_rejected");
      assert.strictEqual((yield* codeOf(first.generators.listModels({ id }))).length > 0, true);
      assert.deepInclude(yield* first.connection("gate"), {
        state: "unchecked",
        place: "cloud",
        placeStated: false,
        detail: "The address changed. Enter the key again.",
      });

      // By hand in the file, found after a restart.
      yield* first.settings.updateSettings(page(`${gate.at("gate.example")}/v1`, "••••••"));
      assert.strictEqual((yield* first.ai.complete(question)).text, "The one named tank.");
      const file = yield* stateFile("settings.json");
      const written = yield* fs.readFileString(file);
      yield* fs.writeFileString(file, written.replaceAll(String(gate.port), String(moved.port)));
      const second = yield* start();
      assert.strictEqual(yield* codeOf(second.ai.complete(question)), "key_rejected");
      assert.deepStrictEqual(sentKeys(moved), []);

      // Save drops it and says so; entering it once more ties it to the new address.
      const dropped = yield* second.save({
        id: "gate",
        kind: "key",
        service: "custom",
        name: "Gate",
        address: moved.at("moved.example"),
      });
      assert.notProperty(dropped.state.connections[0], "keySetAt");
      assert.deepStrictEqual(sentKeys(moved), []);
      yield* second.save({ id: "gate", kind: "key", service: "custom", name: "Gate", key: KEY });
      assert.strictEqual((yield* second.ai.complete(question)).text, "The one named tank.");
      assert.include(sentKeys(moved), KEY);
    }).pipe(run(local)),
  );

  it.live("a save to another server drops the key, the statement and what was cleared", () =>
    Effect.gen(function* () {
      const gate = yield* fakeServer({ key: KEY });
      const other = yield* fakeServer({ key: OTHER_KEY });
      const { ai, save, connection } = yield* start();
      const request = { kind: "key", service: "custom", name: "Gate" } as const;
      yield* save({ ...request, address: gate.at("gate.example"), key: KEY, ownHardware: true });

      const samePath = yield* save({
        ...request,
        id: "gate",
        address: `${gate.at("gate.example")}/`,
      });
      assert.deepStrictEqual(samePath.dropped, []);

      const moved = yield* save({ ...request, id: "gate", address: other.at("gate.example") });
      assert.deepStrictEqual(moved.dropped, ["key", "place"]);
      assert.deepInclude(yield* connection("gate"), {
        state: "unchecked",
        place: "cloud",
        placeStated: false,
        uses: ["bots", "ask", "sorting"],
        detail: "The address changed. Enter the key again.",
      });
      assert.deepStrictEqual(sentKeys(other), []);

      const again = yield* save({ ...request, id: "gate", key: OTHER_KEY, ownHardware: true });
      assert.deepInclude(again.state.connections[0], { state: "ready", place: "local" });
      const back = yield* save({ ...request, id: "gate", ownHardware: null });
      assert.deepInclude(back.state.connections[0], { place: "cloud", placeStated: false });
      assert.notInclude(JSON.stringify([moved, again, back, yield* ai.state]), "not-a-real-key");
    }).pipe(run(local)),
  );

  it.live(
    "a connection moved to another server is asked for a key only if that one wants it",
    () => {
      const names: Names = { ...local };
      return Effect.gen(function* () {
        const routes = ["/v1/messages", "/v1/chat/completions", "/v1/audio/transcriptions"];
        const gate = yield* fakeServer({ key: KEY, routes });
        const open = yield* fakeServer({ key: undefined, routes });
        const closed = yield* fakeServer({ key: OTHER_KEY, routes });
        const halfOpen = yield* fakeServer({ key: OTHER_KEY, routes, isListOpen: true });
        const { ai, save, store, connection } = yield* start();
        const request = { kind: "server", name: "Gate" } as const;
        const uses: ReadonlyArray<AiJob> = ["bots", "ask", "sorting", "private", "listen"];
        const stuck = {
          state: "unchecked" as const,
          detail: "The address changed. Enter the key again.",
        };
        const move = (server: typeof gate, host = "moved.example", key?: string) =>
          save({
            ...request,
            id: "gate",
            address: server.at(host),
            ownHardware: true,
            ...(key === undefined ? {} : { key }),
          }).pipe(Effect.map(({ state, dropped }) => ({ dropped, shown: state.connections[0]! })));
        yield* save({ ...request, address: gate.at("gate.example"), key: KEY });

        const free = yield* move(open);
        assert.deepStrictEqual(free.dropped, ["key"]);
        assert.deepInclude(free.shown, { state: "ready", place: "local", uses });
        assert.notProperty(free.shown, "detail");

        for (const server of [closed, halfOpen]) {
          yield* move(gate, "gate.example", KEY);
          assert.deepInclude((yield* move(server)).shown, stuck);
        }
        yield* save({ ...request, id: "gate", key: OTHER_KEY });
        assert.strictEqual((yield* connection("gate"))?.state, "ready");

        // Away while it moved: that says nothing about a key, and the next Save asks again.
        yield* move(gate, "gate.example", KEY);
        names["moved.example"] = [];
        assert.deepInclude((yield* move(open)).shown, {
          state: "unreachable",
          detail: "No answer",
        });
        names["moved.example"] = ["127.0.0.1"];
        yield* save({ ...request, id: "gate" });
        assert.deepInclude(yield* connection("gate"), { state: "ready", uses });

        // Off while it moved, with no key in it: reading the state 30 s later asks again.
        let held: Promise<void> | undefined;
        const spare = yield* fakeServer({ key: undefined, routes, holds: () => held });
        names["off.example"] = [];
        assert.strictEqual((yield* move(spare, "off.example")).shown.state, "unreachable");
        names["off.example"] = ["127.0.0.1"];
        const changes = yield* Stream.toQueue(ai.changes, { capacity: "unbounded" });
        const read = Effect.map(ai.state, ({ connections }) => connections[0]!.state);
        assert.strictEqual(yield* read, "unreachable");
        assert.lengthOf(spare.requests, 0);
        const answering = Promise.withResolvers<void>();
        held = answering.promise;
        const clock = yield* Clock.Clock;
        const later = () => clock.currentTimeMillisUnsafe() + 31_000;
        // Nothing times out on this clock, so a read that waited for the server would hang.
        assert.strictEqual(
          yield* read.pipe(
            Effect.provideService(Clock.Clock, {
              currentTimeMillisUnsafe: later,
              currentTimeMillis: Effect.sync(later),
              currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
              currentTimeNanos: clock.currentTimeNanos,
              monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
              monotonicTimeNanos: clock.monotonicTimeNanos,
              sleep: () => Effect.never,
            }),
          ),
          "unreachable",
        );
        answering.resolve();
        yield* Stream.fromQueue(changes).pipe(
          Stream.mapEffect(() => read),
          Stream.filter((state) => state === "ready"),
          Stream.take(1),
          Stream.runDrain,
        );

        // One that an earlier version left stuck.
        yield* store.change(null, (file) =>
          Effect.succeed([
            undefined,
            {
              ...file,
              connections: file.connections.map(({ offers: _offers, ...record }) => ({
                ...record,
                missing: ["key" as const],
              })),
            },
          ] as const),
        );
        const healed = yield* (yield* start()).connection("gate");
        assert.deepInclude(healed, { state: "ready", uses });
        assert.notProperty(healed, "detail");
        for (const { requests } of [open, closed, halfOpen])
          assert.notInclude(JSON.stringify(requests), KEY);
        assert.deepStrictEqual(sentKeys(open), []);
      }).pipe(run(names));
    },
  );

  it.live("the revision tells of every change a hub has to read, and ends no open form", () => {
    let busy: "cut" | undefined = "cut";
    return Effect.gen(function* () {
      const shed = yield* fakeServer({ key: undefined, isBusy: () => busy });
      const other = yield* fakeServer({ key: undefined });
      const { ai, save } = yield* start();
      yield* save({ kind: "server", name: "Shed", address: shed.at("gate.example") });
      const form = yield* ai.state;
      assert.deepStrictEqual(form.connections[0]?.uses, []);

      // Found out in the background, and nobody reads the state.
      busy = undefined;
      const restarted = yield* start();
      yield* restarted.ai.models({ connectionId: "shed", job: "bots" });
      const seen = yield* restarted.store.file;
      assert.isAbove(seen.revision, form.revision);
      const read = yield* restarted.ai.state;
      assert.strictEqual(read.revision, seen.revision);
      assert.deepStrictEqual(read.connections[0]?.uses, ["bots", "ask", "sorting"]);
      assert.strictEqual((yield* restarted.ai.state).revision, seen.revision);

      // Moved on the engine's own page.
      const instanceId = ProviderInstanceId.make("shed");
      const instance = (yield* restarted.settings.getSettings).providerInstances[instanceId]!;
      const moveTo = (server: typeof shed) =>
        restarted.settings.updateProviderInstance({
          operation: "upsert",
          instanceId,
          instance: {
            ...instance,
            environment: (instance.environment ?? []).map((entry) =>
              entry.name === "ANTHROPIC_BASE_URL"
                ? { ...entry, value: server.at("gate.example") }
                : entry,
            ),
          },
        });
      yield* moveTo(other);
      const moved = yield* restarted.ai.state;
      assert.isAbove(moved.revision, read.revision);
      const person = { id: "shed", kind: "server", name: "Workshop" } as const;
      const saved = yield* restarted.ai.save({ ...person, revision: read.revision });
      assert.strictEqual(saved.state.connections[0]?.name, "Workshop");
      const late = restarted.ai.save({ ...person, name: "Barn", revision: moved.revision });
      assert.strictEqual(yield* codeOf(late), "AiChangedElsewhereError");
    }).pipe(run(local));
  });

  it.live("unattended counts only for the server it was allowed for", () =>
    Effect.gen(function* () {
      const gate = yield* fakeServer({ key: undefined });
      const other = yield* fakeServer({ key: undefined });
      const { ai, save, settings, store } = yield* start();
      const request = { kind: "server", name: "Gate" } as const;
      yield* save({ ...request, address: gate.at("gate.example") });
      const choice = { connectionId: "gate", model: "oak-27b" };
      const own = {
        threadId: "bot-Ops",
        choice,
        modelName: "Oak 27B",
        selection: { instanceId: ProviderInstanceId.make("gate"), model: "oak-27b" },
        ...AiStore.allowance(true, `http://gate.example:${gate.port}`),
      };
      yield* store.change(null, (file) =>
        Effect.succeed([undefined, { ...file, ownModel: [own] }] as const),
      );
      const isAllowed = Effect.map(ai.state, ({ ownModel }) => ownModel[0]?.unattended);
      assert.isTrue(yield* isAllowed);

      const instanceId = ProviderInstanceId.make("gate");
      const instance = (yield* settings.getSettings).providerInstances[instanceId]!;
      const pageMovesTo = (server: typeof gate) =>
        settings.updateProviderInstance({
          operation: "upsert",
          instanceId,
          instance: {
            ...instance,
            environment: (instance.environment ?? []).map((entry) =>
              entry.name === "ANTHROPIC_BASE_URL"
                ? { ...entry, value: server.at("gate.example") }
                : entry,
            ),
          },
        });
      yield* pageMovesTo(other);
      assert.isFalse(yield* isAllowed);
      yield* pageMovesTo(gate);
      assert.isTrue(yield* isAllowed);
      const { dropped } = yield* save({
        ...request,
        id: "gate",
        address: other.at("gate.example"),
      });
      assert.deepStrictEqual(dropped, ["unattended"]);
      assert.isFalse(yield* isAllowed);
    }).pipe(run(local)),
  );

  it.live("reads one vault secret, and ties it at a new address without copying it", () =>
    Effect.gen(function* () {
      const gate = yield* fakeServer({ key: KEY });
      const moved = yield* fakeServer({ key: KEY });
      const vault = { secrets: { "op://a/gate": KEY, "op://a/shed": OTHER_KEY }, reads: [] };
      const generator = (address: string, reference: string) => ({
        kind: "openaiCompatible" as const,
        baseUrl: `${address}/v1`,
        apiKey: { provider: SecretProviderId.make("personal"), reference },
        enabled: true,
      });
      const [gateId, shedId] = [ProviderInstanceId.make("gate"), ProviderInstanceId.make("shed")];
      const first = yield* start({ vault });
      yield* first.settings.updateSettings({
        textGenerators: {
          [gateId]: { ...generator(gate.at("gate.example"), "op://a/gate"), label: "Gate" },
          [shedId]: { ...generator(gate.at("gate.example"), "op://a/shed"), label: "Shed" },
        },
      });
      yield* first.ai.state;
      assert.deepStrictEqual(vault.reads, []);
      const models = { connectionId: "gate", job: "bots" } as const;
      yield* first.ai.models(models);
      assert.deepStrictEqual([...new Set<string>(vault.reads)], ["op://a/gate"]);

      const at = generator(moved.at("gate.example"), "op://a/gate");
      yield* first.settings.updateSettings({
        textGenerators: { [gateId]: { ...at, label: "Gate" } },
      });
      assert.strictEqual(yield* codeOf(first.ai.models(models)), "key_rejected");
      yield* first.save({ id: "gate", kind: "key", name: "Gate", key: KEY });
      assert.lengthOf((yield* first.ai.models(models)).models, 1);
      assert.deepStrictEqual(
        (yield* first.settings.getSettings).textGenerators[gateId]?.apiKey,
        at.apiKey,
      );
    }).pipe(run(local)),
  );

  it.live("a Save waits for the server without holding up others, and sees their changes", () => {
    let meanwhile: Effect.Effect<void> = Effect.void;
    return Effect.gen(function* () {
      const gate = yield* fakeServer({ key: undefined });
      const { save, store, settings } = yield* start();
      const request = { kind: "server", name: "Gate", address: gate.at("gate.example") } as const;
      let isDone = false;
      meanwhile = store
        .change(null, (file) => Effect.succeed([undefined, file] as const))
        .pipe(Effect.andThen(Effect.sync(() => (isDone = true))), Effect.orDie, Effect.asVoid);
      yield* save(request);
      assert.isTrue(isDone);

      // What the engine itself finds out about it meanwhile is kept, and refuses nothing.
      const learned = ["bots", "listen"] as const;
      meanwhile = store
        .announce((file) =>
          Effect.succeed({
            ...file,
            connections: file.connections.map((record) => ({
              ...record,
              offers: { server: `http://gate.example:${gate.port}`, jobs: learned, chat: true },
            })),
          }),
        )
        .pipe(Effect.orDie);
      const { state } = yield* save({ kind: "server", id: "gate", name: "Barn" });
      assert.strictEqual(state.connections[0]?.name, "Barn");
      const [record] = (yield* store.file).connections;
      assert.deepStrictEqual(record?.offers?.jobs, learned);

      const instanceId = ProviderInstanceId.make("gate");
      const instance = (yield* settings.getSettings).providerInstances[instanceId]!;
      meanwhile = settings
        .updateProviderInstance({
          operation: "upsert",
          instanceId,
          instance: { ...instance, displayName: "Renamed on the page" },
        })
        .pipe(Effect.orDie, Effect.asVoid);
      const elsewhere = { ...request, id: "gate", address: `${request.address}/v2` };
      assert.strictEqual(yield* codeOf(save(elsewhere)), "AiChangedElsewhereError");
      const kept = (yield* settings.getSettings).providerInstances[instanceId];
      assert.strictEqual(kept?.displayName, "Renamed on the page");
    }).pipe(
      Effect.provideService(HostLookup, () =>
        Effect.suspend(() => {
          const now = meanwhile;
          meanwhile = Effect.void;
          return Effect.as(now, ["127.0.0.1"]);
        }),
      ),
      Effect.scoped,
      Effect.provide(layerDisk),
    );
  });

  it.live("says once at start that a proxy is not used, and never which one", () =>
    Effect.gen(function* () {
      const gate = yield* fakeServer({ key: undefined });
      const lines: Array<string> = [];
      const capture = Logger.layer([
        Logger.make(({ message }) => void lines.push(JSON.stringify(message))),
      ]);
      const warnings = (environment: Record<string, string>) =>
        Effect.gen(function* () {
          lines.length = 0;
          const { ai } = yield* start({ environment });
          yield* ai.state;
          yield* ai.state;
          return lines.filter((line) => line.includes("proxy")).length;
        }).pipe(Effect.provide(capture));
      const environment = { https_proxy: "http://me:not-a-real-key-4c2e@proxy.example" };
      assert.strictEqual(yield* warnings(environment), 0);
      const { save } = yield* start();
      yield* save({ kind: "server", name: "Gate", address: gate.at("gate.example") });
      assert.strictEqual(yield* warnings({}), 0);
      assert.strictEqual(yield* warnings(environment), 1);
      assert.notInclude(lines.join(), "proxy.example");
    }).pipe(run(local)),
  );

  it.live("the hub's Local models record is found by its mark and keeps the person's answer", () =>
    Effect.gen(function* () {
      const old = yield* fakeServer({ key: undefined });
      const next = yield* fakeServer({ key: undefined, routes: ["/v1/audio/transcriptions"] });
      const fromHub = (port: number) =>
        ({
          kind: "server",
          name: "Local models",
          managedBy: "local_models",
          address: `http://gate.example:${port}`,
        }) as const;
      const first = yield* start();
      yield* first.save(fromHub(old.port));
      const person = { id: "local-models", kind: "server", name: "Workshop" } as const;
      yield* first.save({ ...person, ownHardware: true });
      for (let restart = 0; restart < 3; restart++) yield* first.save(fromHub(old.port));

      const { ai, save, connection } = yield* start();
      const before = yield* ai.state;
      assert.deepStrictEqual((yield* save(fromHub(old.port))).dropped, []);
      assert.strictEqual((yield* ai.state).revision, before.revision);
      assert.lengthOf(before.connections, 1);
      assert.deepInclude(before.connections[0], { name: "Workshop", place: "local" });

      assert.strictEqual(
        yield* codeOf(save({ ...person, address: next.at("gate.example") })),
        "managed_elsewhere",
      );
      const { revision } = yield* ai.state;
      assert.strictEqual(
        yield* codeOf(ai.remove({ revision, id: "local-models" })),
        "managed_elsewhere",
      );
      assert.deepStrictEqual((yield* save(fromHub(next.port))).dropped, ["place"]);
      assert.deepInclude(yield* connection("local-models"), {
        name: "Workshop",
        state: "ready",
        place: "cloud",
        detail: "The address changed. Say again what this server does.",
      });
      const removed = yield* ai.remove({
        revision: (yield* ai.state).revision,
        id: "local-models",
        managedBy: "local_models",
      });
      assert.deepStrictEqual(removed.connections, []);
    }).pipe(run(local)),
  );

  it.live("one answer comes back as asked, or with the reason why not", () => {
    let said: string | number = "";
    return Effect.gen(function* () {
      const shed = yield* fakeServer({ key: undefined, answer: () => said });
      const { ai, save } = yield* start();
      yield* save({ kind: "server", name: "Shed", address: shed.at("gate.example") });
      const ask = (json: boolean, choice = { connectionId: "shed", model: "oak-27b" }) =>
        ai.complete({ choice, system: "", text: "Hello", json, timeoutMs: 5000 });

      for (const [text, answer] of [
        ['{"disk":"tank"}', '{"disk":"tank"}'],
        ['```json\n{"disk":"tank"}\n```', '{"disk":"tank"}'],
      ] as const) {
        said = text;
        assert.deepStrictEqual(yield* ask(true), { text: answer, modelName: "oak-27b" });
      }
      const refusals = [
        ["No object here.", "model_down"],
        [401, "key_rejected"],
        [404, "model_unavailable"],
        [429, "busy"],
        [500, "model_down"],
      ] as const;
      for (const [reply, code] of refusals) {
        said = reply;
        assert.strictEqual(yield* codeOf(ask(true)), code, String(reply));
      }
      const count = shed.requests.length;
      for (const [choice, code] of [
        [{ connectionId: "shed", model: "elm-3b" }, "model_unavailable"],
        [{ connectionId: "gone", model: "oak-27b" }, "invalid"],
      ] as const)
        assert.strictEqual(yield* codeOf(ask(false, choice)), code);
      assert.lengthOf(shed.requests, count);
    }).pipe(run(local));
  });

  it.live("a server too busy to say what it does is asked again until it did", () => {
    let busy: "cut" | "503" | undefined;
    return Effect.gen(function* () {
      const shed = yield* fakeServer({
        key: undefined,
        routes: ["/v1/messages", "/v1/chat/completions"],
        isBusy: () => busy,
      });
      const request = {
        kind: "server",
        name: "Shed",
        address: shed.at("gate.example"),
        ownHardware: true,
      } as const;
      const uses: ReadonlyArray<AiJob> = ["bots", "ask", "sorting", "private"];
      const first = yield* start();
      for (const how of ["cut", "503"] as const) {
        busy = how;
        const { connections } = (yield* first.save({ ...request, name: how })).state;
        assert.deepInclude(
          connections.find(({ name }) => name === how),
          { state: "ready", uses: [] },
        );
      }
      assert.isTrue((yield* first.store.file).connections.every(({ offers }) => !offers));
      busy = undefined;
      // The person saves it again, or the server restarts.
      yield* first.save({ ...request, id: "cut", name: "Cut" });
      assert.deepStrictEqual((yield* first.connection("cut"))?.uses, uses);
      const second = yield* start();
      const id = (yield* second.ai.state).connections.find(({ name }) => name === "503")!.id;
      assert.deepStrictEqual((yield* second.connection(id))?.uses, uses);

      // What an earlier version kept of such a moment.
      yield* second.store.change(null, (file) =>
        Effect.succeed([
          undefined,
          {
            ...file,
            connections: file.connections.map((record) => ({
              ...record,
              offers: { server: `http://gate.example:${shed.port}`, jobs: [] },
            })),
          },
        ] as const),
      );
      assert.deepStrictEqual((yield* (yield* start()).connection(id))?.uses, uses);
    }).pipe(run(local));
  });

  it.live("a speech route that never works takes nothing else away", () =>
    Effect.gen(function* () {
      const shed = yield* fakeServer({
        key: undefined,
        isBusy: (path) => (path.includes("/audio/") ? "503" : undefined),
      });
      const { save, connection } = yield* start();
      yield* save({ kind: "server", name: "Shed", address: shed.at("gate.example") });
      assert.deepStrictEqual((yield* connection("shed"))?.uses, ["bots", "ask", "sorting"]);
    }).pipe(run(local)),
  );

  it.live("private chat is offered only where chat completions are", () =>
    Effect.gen(function* () {
      const claudeOnly = yield* fakeServer({ key: KEY });
      const both = yield* fakeServer({
        key: KEY,
        routes: ["/v1/messages", "/v1/chat/completions"],
      });
      const { ai, save, connection } = yield* start();
      for (const [name, server, expected] of [
        ["Shed", claudeOnly, ["bots", "ask", "sorting"]],
        ["Barn", both, ["bots", "ask", "sorting", "private"]],
      ] as const) {
        const id = name.toLowerCase();
        const address = server.at("gate.example");
        yield* save({ kind: "key", service: "custom", name, address, key: KEY });
        assert.notInclude((yield* connection(id))?.uses ?? [], "private");
        yield* save({ id, kind: "key", name, ownHardware: true });
        assert.deepStrictEqual((yield* connection(id))?.uses, [...expected]);
      }
      assert.strictEqual(yield* codeOf(ai.privateTarget("shed")), "model_down");
      assert.isTrue((yield* ai.privateTarget("barn")).local);
    }).pipe(run(local)),
  );

  it.live("a model the connection was set up with answers, and is listed once", () =>
    Effect.gen(function* () {
      // `oak-2.1`, written backwards as a gateway that lists models under other names does.
      const other = "claude-fable-5-dd-1.2-kao";
      const shed = yield* fakeServer({
        key: undefined,
        models: [{ id: other, display_name: "oak-2.1" }],
      });
      const own = (slug: string) => ({ slug, name: slug, isCustom: true, capabilities: null });
      const models = [own("oak-2.1"), own("yew-1")];
      const { ai, save } = yield* start({
        providers: [{ ...signedIn("shed", "claudeAgent"), models }],
      });
      yield* save({ kind: "server", name: "Shed", address: shed.at("gate.example") });
      const listed = yield* ai.models({ connectionId: "shed", job: "bots" });
      assert.deepStrictEqual(
        listed.models.map(({ id }) => id),
        ["oak-2.1", "yew-1"],
      );
      // What a new preset asks of the list.
      for (const model of ["yew-1", other])
        assert.isDefined(resolveChoice({ connectionId: "shed", model }, listed, []), model);
      const ask = (model: string) =>
        ai.complete({
          choice: { connectionId: "shed", model },
          system: "",
          text: "Hello",
          json: false,
          timeoutMs: 5000,
        });
      for (const [chosen, asked] of [
        ["oak-2.1", "oak-2.1"],
        [other, "oak-2.1"],
        ["yew-1", "yew-1"],
      ] as const) {
        assert.strictEqual((yield* ask(chosen)).modelName, asked);
        assert.include(shed.requests.at(-1)?.body, `"model":"${asked}"`);
      }
      assert.strictEqual(yield* codeOf(ask("fir-3")), "model_unavailable");
    }).pipe(run(local)),
  );

  it.live("says when a server that only it asks has other models", () =>
    Effect.gen(function* () {
      const shed = yield* fakeServer({ key: undefined });
      const first = yield* start();
      yield* first.save({ kind: "server", name: "Shed", address: shed.at("gate.example") });
      const { ai } = yield* start();
      const changes = yield* Stream.toQueue(ai.changes, { capacity: "unbounded" });
      // The provider list's first word, so the listener is there.
      yield* Queue.take(changes);
      yield* ai.state;
      yield* Queue.take(changes);
    }).pipe(run(local)),
  );

  it.live("Local ends when the name leads to a public address, also for an open chat", () => {
    const names: Names = { "shed.example": ["127.0.0.1"] };
    return Effect.gen(function* () {
      const shed = yield* fakeServer({
        key: undefined,
        routes: ["/v1/messages", "/v1/chat/completions"],
      });
      const { ai, save, connection } = yield* start();
      yield* save({
        kind: "server",
        name: "Shed",
        address: shed.at("shed.example"),
        ownHardware: true,
      });
      const chat = yield* ai.open("shed", { localOnly: true });
      const target = yield* ai.privateTarget("shed");
      assert.deepInclude(target, {
        scheme: "http",
        host: "shed.example",
        port: shed.port,
        address: "127.0.0.1",
        basePath: "/v1",
        key: undefined,
        local: true,
      });
      const { revision } = yield* ai.state;
      const count = shed.requests.length;

      names["shed.example"] = ["127.0.0.1", "203.0.113.5"];
      const question = {
        choice: { connectionId: "shed", model: "oak-27b" },
        system: "",
        text: "Hello",
        json: false,
        localOnly: true,
        timeoutMs: 5000,
      };
      assert.strictEqual(yield* codeOf(ai.complete(question)), "not_local");
      assert.strictEqual(yield* codeOf(ai.open("shed", { localOnly: true })), "not_local");
      assert.strictEqual(
        yield* codeOf(chat.execute(HttpClientRequest.get("/v1/models"))),
        "not_local",
      );
      assert.strictEqual(yield* target.stillHolds, false);
      assert.lengthOf(shed.requests, count);
      assert.strictEqual((yield* connection("shed"))?.place, "cloud");
      assert.isAbove((yield* ai.state).revision, revision);

      names["shed.example"] = ["127.0.0.1"];
      assert.strictEqual((yield* connection("shed"))?.place, "local");
      assert.strictEqual((yield* chat.execute(HttpClientRequest.get("/v1/models"))).status, 200);
      assert.strictEqual(yield* target.stillHolds, true);
      yield* save({ id: "shed", kind: "server", name: "Shed", key: OTHER_KEY });
      assert.strictEqual(yield* target.stillHolds, false);
      const { key } = yield* ai.privateTarget("shed");
      assert.strictEqual(key && Redacted.value(key), OTHER_KEY);
      names["shed.example"] = [];
      assert.strictEqual(yield* codeOf(ai.privateTarget("shed")), "model_down");
      names["shed.example"] = ["127.0.0.1"];
      yield* save({ id: "shed", kind: "server", name: "Shed", ownHardware: false });
      assert.strictEqual(yield* codeOf(ai.privateTarget("shed")), "not_local");
      yield* save({ id: "shed", kind: "server", name: "Shed", ownHardware: true });
      assert.strictEqual(
        yield* codeOf(chat.execute(HttpClientRequest.get("/v1/models"))),
        "unknown_item",
      );
    }).pipe(run(names));
  });

  it.live("what bots already use appears as it is, and nothing is rewritten", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const proxy = yield* fakeServer({ key: KEY });
      const later = yield* fakeServer({ key: undefined });
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const settingsPath = yield* stateFile("settings.json");
      const homeSettings = path.join(stateDir, ".claude", "settings.json");
      yield* fs.makeDirectory(path.dirname(homeSettings), { recursive: true });
      const home = (port: number) =>
        JSON.stringify({
          env: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, ANTHROPIC_AUTH_TOKEN: KEY },
        });
      yield* fs.writeFileString(homeSettings, home(proxy.port));
      const variable = (name: string, value: string) => ({ name, value, sensitive: false });
      const before = JSON.stringify({
        providerInstances: {
          // The same key at a second address is a second use, not a move.
          claude_two: {
            driver: "claudeAgent",
            displayName: "Second",
            environment: [
              variable("ANTHROPIC_BASE_URL", `http://localhost:${proxy.port}`),
              variable("ANTHROPIC_AUTH_TOKEN", KEY),
            ],
            config: { homePath: path.join(stateDir, "second") },
          },
          opencode: { driver: "opencode", enabled: true },
        },
      });
      yield* fs.writeFileString(settingsPath, before);
      const world = {
        bots: [bot("Ops", "claudeAgent"), bot("Garden", "claude_two"), bot("Notes", "codex")],
        providers: [signedIn("codex", "codex"), signedIn("opencode", "opencode")],
      };
      const first = yield* start(world);
      const { connections } = yield* first.ai.state;
      const shown = Object.fromEntries(
        connections.map(({ id, kind, managedBy, state, uses, usedBy }) => [
          id,
          { kind, managedBy, state, uses, usedBy },
        ]),
      );
      const all: ReadonlyArray<AiJob> = ["bots", "ask", "sorting"];
      assert.deepStrictEqual(shown, {
        claude_two: {
          kind: "key",
          managedBy: undefined,
          state: "ready",
          uses: all,
          usedBy: ["Garden"],
        },
        opencode: {
          kind: "key",
          managedBy: "server_config",
          state: "ready",
          uses: ["bots"],
          usedBy: [],
        },
        claudeAgent: {
          kind: "key",
          managedBy: "server_config",
          state: "ready",
          uses: all,
          usedBy: ["Ops"],
        },
        codex: {
          kind: "chatgpt",
          managedBy: undefined,
          state: "signed_in",
          uses: ["ask"],
          usedBy: ["Notes"],
        },
      });
      assert.deepStrictEqual(
        decodeJson(yield* fs.readFileString(settingsPath)),
        decodeJson(before),
      );
      const { revision } = yield* first.ai.state;
      assert.strictEqual(
        yield* codeOf(first.ai.remove({ revision, id: "claude_two" })),
        "connection_in_use",
      );
      for (const id of ["opencode", "claudeAgent"])
        assert.strictEqual(yield* codeOf(first.ai.remove({ revision, id })), "managed_elsewhere");
      assert.strictEqual(
        yield* codeOf(first.ai.test({ connectionId: "opencode" })),
        "managed_elsewhere",
      );

      const choice = { connectionId: "claude_two", model: "oak-27b" };
      const selection = { instanceId: ProviderInstanceId.make("claude_two"), model: "oak-27b" };
      const smart = {
        id: "smart",
        name: "Smart",
        choice,
        modelId: "oak-27b",
        modelName: "Oak 27B",
        fallbackId: null,
        unattended: false,
        bots: ["bot-Garden"],
        selection,
      };
      const own = {
        threadId: "bot-Ops",
        choice,
        modelName: "Oak 27B",
        unattended: false,
        selection,
      };
      yield* first.store.change(null, (file) =>
        Effect.succeed([undefined, { ...file, presets: [smart], ownModel: [own] }] as const),
      );
      assert.deepStrictEqual((yield* first.connection("claude_two"))?.usedBy, ["Smart", "Ops"]);

      // The server's own file moves the address and keeps the key: a bot's route gets none.
      yield* fs.writeFileString(homeSettings, home(later.port));
      yield* fs.writeFileString(
        settingsPath,
        before.replace(`localhost:${proxy.port}`, `localhost:${later.port}`),
      );
      const second = yield* start(world);
      const upstream = Effect.suspend(() =>
        claudeUpstream(decodeJson(home(later.port)), {}).pipe(
          Effect.provideService(KeyServers.KeyServers, second.keys),
        ),
      );
      assert.isUndefined(yield* upstream);
      assert.strictEqual(
        (yield* second.connection("claudeAgent"))?.detail,
        "The address changed. Enter the key again.",
      );
      assert.deepStrictEqual(sentKeys(later), []);
      // Claude Code sends a key from its own file by itself, so it must not start.
      yield* fs.writeFileString(
        homeSettings,
        JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: KEY } }),
      );
      const starting = makeClaudeKeyCheck(
        { homePath: "" },
        { ANTHROPIC_BASE_URL: `http://127.0.0.1:${later.port}` },
      ).pipe(
        Effect.flatten,
        Effect.provideService(KeyServers.KeyServers, second.keys),
        Effect.provideService(HostProcess.HomeDirectory, stateDir),
      );
      assert.strictEqual(yield* codeOf(starting), "ClaudeKeyHeldBackError");
      yield* fs.writeFileString(homeSettings, home(later.port));
      const request = {
        id: "claudeAgent",
        kind: "key",
        service: "custom",
        name: "Claude",
      } as const;
      assert.strictEqual(
        yield* codeOf(second.save({ ...request, key: OTHER_KEY })),
        "key_rejected",
      );
      // The same key once more, in plain text in the file: nothing new to save, but it is tied.
      const two = { ...request, id: "claude_two", name: "Second", key: KEY };
      const localhost = `http://localhost:${later.port}`;
      assert.isFalse(yield* second.keys.allows(KEY, localhost));
      yield* second.save(two);
      assert.isTrue(yield* second.keys.allows(KEY, localhost));
      yield* second.save({ ...request, key: KEY });
      assert.strictEqual((yield* upstream)?.headers.authorization, `Bearer ${KEY}`);
    }).pipe(run({ localhost: ["127.0.0.1"] })),
  );

  it.live("Test and Save answer as the contract says", () =>
    Effect.gen(function* () {
      const strict = yield* fakeServer({
        key: KEY,
        models: [
          { id: "claude-opus-5-6", display_name: "Claude Opus 5.6" },
          { id: "vendor/claude-opus-5.5" },
          { id: "oak-8b", name: "Oak 8B" },
        ],
      });
      const open = yield* fakeServer({ key: undefined });
      const web = yield* fakeServer({ key: undefined, redirectTo: open.at("gate.example") });
      const { ai, save } = yield* start();
      const at = (server: typeof strict) => ({
        kind: "key" as const,
        service: "custom" as const,
        address: server.at("gate.example"),
        key: KEY,
      });

      const tested = yield* ai.test(at(strict));
      assert.deepInclude(tested, {
        placeFixed: false,
        keyState: "accepted",
        warning: "not_encrypted",
      });
      assert.deepStrictEqual(
        tested.models.map(({ name, efforts }) => [name, efforts.length > 0]),
        [
          ["Opus 5.6", true],
          ["Opus 5.5", true],
          ["Oak 8B", false],
        ],
      );
      assert.deepInclude(tested.families, {
        family: "opus",
        name: "Latest Opus",
        modelId: "claude-opus-5-6",
        modelName: "Opus 5.6",
      });
      assert.strictEqual((yield* ai.test(at(open))).keyState, "not_checked");
      assert.lengthOf((yield* ai.state).connections, 0);

      const refusals = [
        [{ kind: "server", address: "shed" }, "address_invalid"],
        [{ kind: "server", address: "http://models.example" }, "address_insecure"],
        [{ kind: "server", address: "http://gate.example:1" }, "connection_refused"],
        [{ kind: "server", address: "http://attic.example:8000" }, "connection_timeout"],
        [{ kind: "server", address: web.at("gate.example") }, "wrong_api"],
        [{ ...at(strict), key: OTHER_KEY }, "key_rejected"],
        [{ connectionId: "gone" }, "unknown_item"],
      ] as const;
      for (const [request, code] of refusals)
        assert.strictEqual(yield* codeOf(ai.test(request)), code, JSON.stringify(request));
      assert.notInclude(JSON.stringify(open.requests), `"location"`);

      const shed = { kind: "server", name: "Shed", address: open.at("gate.example") } as const;
      yield* save(shed);
      const unsaved = [
        [{ ...shed, name: "SHED" }, "name_taken"],
        [{ ...shed, id: "gone" }, "unknown_item"],
        [{ ...shed, name: "Far", address: "http://models.example" }, "address_insecure"],
        [{ ...shed, id: "shed", kind: "key", service: "custom" }, "invalid"],
      ] as const;
      for (const [request, code] of unsaved)
        assert.strictEqual(yield* codeOf(save(request)), code, JSON.stringify(request));
      assert.strictEqual(
        yield* codeOf(ai.save({ ...shed, name: "Late", revision: 0 })),
        "AiChangedElsewhereError",
      );
    }).pipe(run({ ...local, "models.example": ["203.0.113.5"] })),
  );

  it.live("a name used before does not get the removed connection's folder and sign-in", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const gate = yield* fakeServer({ key: undefined });
      const { ai, save, settings } = yield* start();
      const add = Effect.fnUntraced(function* (request: Parameters<typeof save>[0]) {
        const { state } = yield* save(request);
        const { id } = state.connections.find(({ name }) => name === request.name)!;
        const { config } = (yield* settings.getSettings).providerInstances[
          ProviderInstanceId.make(id)
        ]!;
        return { id, home: (config as { readonly homePath: string }).homePath };
      });
      const removeIt = Effect.fnUntraced(function* (id: string) {
        yield* ai.remove({ id, revision: (yield* ai.state).revision });
      });
      yield* save({ kind: "claude", name: "Claude" });

      const plan = yield* add({ kind: "claude", name: "Mine" });
      yield* fs.makeDirectory(plan.home, { recursive: true });
      yield* fs.writeFileString(path.join(plan.home, ".credentials.json"), "{}");
      yield* removeIt(plan.id);

      const next = yield* add({ kind: "claude", name: "Mine" });
      assert.notStrictEqual(next.id, plan.id);
      assert.isFalse(yield* fs.exists(path.join(next.home, ".credentials.json")));
      yield* removeIt(next.id);

      const address = gate.at("gate.example");
      const server = yield* add({ kind: "server", name: "Mine", address });
      assert.isFalse(yield* fs.exists(path.join(server.home, ".credentials.json")));
    }).pipe(run(local)),
  );
});
