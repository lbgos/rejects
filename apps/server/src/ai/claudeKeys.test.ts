import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerSettings as Settings,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as References from "effect/References";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { claudeUpstream } from "../bots/BotModelProxy.ts";
import * as ServerConfig from "../config.ts";
import { mergeClaudeProcessEnvironment } from "../provider/Drivers/ClaudeHome.ts";
import { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import * as ServerSettings from "../serverSettings.ts";
import { resolveProviderInstanceTerminalEnvironment } from "../terminal/Manager.ts";
import { makeClaudeKeyCheck } from "./claudeKeys.ts";
import { tieEnteredKeys, withOwnPassword } from "./enteredKeys.ts";
import * as KeyServers from "./KeyServers.ts";

const KEY = "not-a-real-key-4c2e";
const GATE = "http://gate.example:8000";
const id = ProviderInstanceId.make("gate");
const lines: Array<unknown> = [];

const withKey = (address: string): Settings => ({
  ...DEFAULT_SERVER_SETTINGS,
  providerInstances: {
    [id]: {
      driver: ProviderDriverKind.make("claudeAgent"),
      config: {},
      environment: [
        { name: "ANTHROPIC_BASE_URL", value: address, sensitive: false },
        { name: "ANTHROPIC_AUTH_TOKEN", value: KEY, sensitive: true },
      ],
    },
  },
});

/** Who would send the key to this address, asked of each place that hands one out. */
const sendersTo = Effect.fn("sendersTo")(function* (address: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const settings = withKey(address);
  const variables = settings.providerInstances[id]!.environment!;
  const route = yield* claudeUpstream(undefined, {
    ANTHROPIC_BASE_URL: address,
    ANTHROPIC_AUTH_TOKEN: KEY,
  });
  const claude = yield* mergeClaudeProcessEnvironment({ homePath: "" }, variables, {});
  const terminal = yield* ServerSettings.ServerSettingsService.pipe(
    Effect.flatMap((serverSettings) =>
      resolveProviderInstanceTerminalEnvironment({
        deriveProviderInstanceConfigMap,
        serverSettings,
        fileSystem,
        path,
        rawProviderInstanceId: id,
        env: undefined,
      }),
    ),
    Effect.provide(ServerSettings.layerTest({ providerInstances: settings.providerInstances })),
  );
  const remote = yield* withOwnPassword({ serverUrl: address, serverPassword: KEY });
  return Object.entries({
    route: route?.headers.authorization,
    process: claude.ANTHROPIC_AUTH_TOKEN,
    terminal: terminal.ANTHROPIC_AUTH_TOKEN,
    opencode: remote.serverPassword,
  }).flatMap(([name, key]) => (key?.includes(KEY) ? [name] : []));
});

const layer = Layer.unwrap(
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig.ServerConfig;
    return Layer.mergeAll(
      KeyServers.layer.pipe(Layer.provide(ServerSecretStore.layer)),
      Layer.succeed(HostProcess.Environment, {}),
      Layer.succeed(HostProcess.HomeDirectory, stateDir),
      Logger.layer([Logger.make(({ message }) => void lines.push(message))]),
    );
  }),
).pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "claude-keys-" })),
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);

const writeHome = Effect.fn("writeHome")(function* (env: Record<string, string>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = path.join(yield* HostProcess.HomeDirectory, ".claude");
  yield* fs.makeDirectory(home, { recursive: true });
  yield* fs.writeFileString(path.join(home, "settings.json"), JSON.stringify({ env }));
});

/** A key entered for GATE, after the keys from before the check were read in. */
const enterKey = Effect.gen(function* () {
  yield* (yield* KeyServers.KeyServers).imported;
  yield* tieEnteredKeys(DEFAULT_SERVER_SETTINGS, withKey(GATE));
});

describe("a key and the address it goes to", () => {
  const everyone = ["route", "process", "terminal", "opencode"];
  it.effect.each([
    [`${GATE}/v1`, everyone],
    ["HTTP://Gate.Example:8000", everyone],
    ["http:/gate.example:8000", everyone],
    [`  ${GATE}  `, everyone],
    [`http://me@gate.example:8000`, everyone],
    ["http:/moved.example:8000", []],
    ["http:moved.example:8000", []],
    ["http:\\\\moved.example:8000", []],
    ["HTTP:/MOVED.example:8000", []],
    ["http://gate.example:8000@moved.example:8000", []],
    ["  http:/moved.example:8000  ", []],
    ["gate.example:8000", []],
    ["https:", []],
  ] as const)("%s", ([address, expected]) =>
    Effect.gen(function* () {
      yield* enterKey;
      assert.deepStrictEqual(yield* sendersTo(address), [...expected]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("belongs to the address in Claude Code's own settings.json when that has one", () =>
    Effect.gen(function* () {
      const keys = yield* KeyServers.KeyServers;
      yield* keys.imported;
      yield* writeHome({ ANTHROPIC_BASE_URL: GATE });
      yield* tieEnteredKeys(DEFAULT_SERVER_SETTINGS, withKey("http://other.example"));
      assert.isDefined(yield* keys.tiedAt(KEY, GATE));
      assert.isUndefined(yield* keys.tiedAt(KEY, "http://other.example:80"));
      assert.deepStrictEqual(yield* sendersTo("http://other.example"), ["process", "terminal"]);

      yield* writeHome({ ANTHROPIC_BASE_URL: "http://moved.example" });
      assert.deepStrictEqual(yield* sendersTo(GATE), ["route", "opencode"]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a server without a key keeps its placeholder when its address moves", () =>
    Effect.gen(function* () {
      yield* (yield* KeyServers.KeyServers).imported;
      for (const value of [GATE, "http://moved.example"]) {
        const { ANTHROPIC_AUTH_TOKEN } = yield* mergeClaudeProcessEnvironment(
          { homePath: "" },
          [
            { name: "ANTHROPIC_BASE_URL", value, sensitive: false },
            { name: "ANTHROPIC_AUTH_TOKEN", value: "none", sensitive: false },
          ],
          {},
        );
        assert.strictEqual(ANTHROPIC_AUTH_TOKEN, "none");
      }
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a key that is held back does not make Claude Code send its login instead", () =>
    Effect.gen(function* () {
      yield* enterKey;
      const process = (address: string, name: string) =>
        mergeClaudeProcessEnvironment(
          { homePath: "" },
          [
            { name: "ANTHROPIC_BASE_URL", value: address, sensitive: false },
            { name, value: KEY, sensitive: true },
          ],
          {},
        );
      for (const name of ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"]) {
        const moved = yield* process("http://moved.example", name);
        assert.strictEqual(moved.ANTHROPIC_AUTH_TOKEN, "none");
        assert.isUndefined(moved.ANTHROPIC_API_KEY);
        assert.strictEqual((yield* process(GATE, name))[name], KEY);
      }
      // Nothing was held back here: a gateway that takes the login itself goes on getting it.
      const plan = yield* mergeClaudeProcessEnvironment(
        { homePath: "" },
        [{ name: "ANTHROPIC_BASE_URL", value: "http://moved.example", sensitive: false }],
        {},
      );
      assert.isUndefined(plan.ANTHROPIC_AUTH_TOKEN);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a terminal hides the server's own key from another address", () =>
    Effect.gen(function* () {
      yield* enterKey;
      const environment = yield* resolveProviderInstanceTerminalEnvironment({
        deriveProviderInstanceConfigMap,
        serverSettings: yield* ServerSettings.ServerSettingsService,
        fileSystem: yield* FileSystem.FileSystem,
        path: yield* Path.Path,
        rawProviderInstanceId: id,
        env: undefined,
      }).pipe(Effect.provideService(HostProcess.Environment, { ANTHROPIC_AUTH_TOKEN: KEY }));
      // Missing would let the shell inherit it.
      assert.strictEqual(environment.ANTHROPIC_AUTH_TOKEN, "");
    }).pipe(
      Effect.provide(
        Layer.merge(
          layer,
          ServerSettings.layerTest({
            providerInstances: {
              [id]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                config: {},
                environment: [
                  { name: "ANTHROPIC_BASE_URL", value: "http://moved.example", sensitive: false },
                ],
              },
            },
          }),
        ),
      ),
    ),
  );

  it.effect("stops Claude Code when its own file holds the key and another address", () =>
    Effect.gen(function* () {
      yield* enterKey;
      const check = yield* makeClaudeKeyCheck({ homePath: "" }, {});
      yield* writeHome({ ANTHROPIC_BASE_URL: GATE, ANTHROPIC_AUTH_TOKEN: KEY });
      yield* check;
      const moved = "http://moved.example";
      yield* writeHome({ ANTHROPIC_BASE_URL: moved, ANTHROPIC_AUTH_TOKEN: KEY });
      const error = yield* Effect.flip(check);
      assert.strictEqual(
        error.message,
        "Claude Code was not started. The address in its settings.json changed, and the key was entered for another one. Enter the key again in the AI connections.",
      );
      yield* (yield* KeyServers.KeyServers).tie(KEY, `${moved}:80`);
      yield* check;
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "says once per key and server that a key was held back, and never for a silent read",
    () =>
      Effect.gen(function* () {
        yield* enterKey;
        lines.length = 0;
        const { allows } = yield* KeyServers.KeyServers;
        const ask = allows(KEY, "http://moved.example:80");
        yield* ask.pipe(Effect.provideService(References.MinimumLogLevel, "None"));
        assert.lengthOf(lines, 0);
        yield* ask;
        yield* ask;
        assert.lengthOf(lines, 1);
        yield* allows(KEY, "http://third.example:80");
        assert.lengthOf(lines, 2);
        assert.notInclude(JSON.stringify(lines), KEY);
      }).pipe(Effect.provide(layer)),
  );
});
