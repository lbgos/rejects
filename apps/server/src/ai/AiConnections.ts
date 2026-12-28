// @effect-diagnostics nodeBuiltinImport:off - Effect's Crypto has no synchronous digest.
import * as NodeCrypto from "node:crypto";
import {
  type AiCompleteAnswer,
  type AiCompleteRequest,
  type AiConnection,
  type AiConnectionRemoveRequest,
  type AiConnectionSaveAnswer,
  type AiConnectionSaveRequest,
  type AiJob,
  type AiModels,
  type AiModelsRequest,
  type AiService,
  type AiSignInAnswer,
  type AiSignInRequest,
  type AiState,
  type AiTestAnswer,
  type AiTestRequest,
  type BotSummary,
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  type ProviderInstanceConfig,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { constVoid } from "effect/Function";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { type HttpClientError, HttpClientRequest, type HttpClientResponse } from "effect/http";
import { ChildProcessSpawner } from "effect/process";
import { BotSandbox } from "../bots/BotSandbox.ts";
import * as BotStore from "../bots/BotStore.ts";
import * as ServerConfig from "../config.ts";
import { CallPolicy } from "../policy/CallPolicy.ts";
import { resolveClaudeModelCatalog } from "../provider/ClaudeModelCatalog.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { SECRET_REDACTED } from "../settingsSecrets.ts";
import { type AiAddress, isInsecure, lookUp, parseAddress, sendTo } from "./address.ts";
import { AiError } from "./AiError.ts";
import {
  AiChangedElsewhereError,
  type AiFile,
  AiStore,
  type AiStoreUnreadableError,
  AiStoreWriteError,
  isUnattended,
  type StoredConnection,
  type StoredOwnModel,
  type StoredPreset,
} from "./AiStore.ts";
import { KeyServers } from "./KeyServers.ts";
import {
  answer,
  describeModels,
  findModel,
  familiesOf,
  isNewerIn,
  listModels,
  type ModelServer,
  onceEach,
  offeredJobs,
  provesKey,
  readsPictures,
  shortModelName,
} from "./modelApi.ts";
import {
  claudeCommand,
  claudeSignInTime,
  claudeSignOut,
  codexSignOut,
  type CodexSignIn,
  startCodexSignIn,
} from "./signIn.ts";
import { NO_KEY } from "./claudeKeys.ts";
import {
  type AiSource,
  keyHeaders,
  readSources,
  serverBehind,
  SERVICE_ADDRESS,
} from "./sources.ts";

/** One connection's server, fixed at the address that was checked when it was opened. */
export interface AiReach {
  readonly connectionId: string;
  readonly name: string;
  readonly place: "local" | "cloud";
  /** What the server speaks: Anthropic messages or OpenAI chat completions. */
  readonly api: "anthropic" | "openai";
  /**
   * Sends a request whose URL is a path such as `/v1/models`. The key is added here, and only for
   * the server it was entered for. No redirect is followed and no proxy is used. It fails with
   * `unknown_item` once the connection was edited or removed, and with `not_local` once a
   * connection opened as Local no longer is; either ends whatever was opened on it.
   */
  readonly execute: (
    request: HttpClientRequest.HttpClientRequest,
  ) => Effect.Effect<
    HttpClientResponse.HttpClientResponse,
    AiError | HttpClientError.HttpClientError
  >;
}

/** The one server a private chat talks to from open to close. */
interface AiPrivateTarget {
  readonly connectionId: string;
  readonly name: string;
  readonly api: "anthropic" | "openai";
  readonly scheme: "http" | "https";
  /** As the person wrote it, for the Host header and the certificate; never looked up again. */
  readonly host: string;
  readonly port: number;
  /** The IP address `host` had when it was checked. */
  readonly address: string;
  /** What comes before `/chat/completions` and `/models`, such as `/v1`. */
  readonly basePath: string;
  readonly key: Redacted.Redacted<string> | undefined;
  readonly local: boolean;
  /** Asks the server; false when it says nothing. */
  readonly readsPictures: (model: string) => Effect.Effect<boolean>;
  /** False once the connection was edited in any way or removed, or its place changed. */
  readonly stillHolds: Effect.Effect<boolean>;
}

export type AiWriteError =
  | AiError
  | AiChangedElsewhereError
  | AiStoreUnreadableError
  | AiStoreWriteError;

/** The person's connections to AI providers. A connection is a provider instance or text generator. */
export class AiConnections extends Context.Service<
  AiConnections,
  {
    readonly state: Effect.Effect<AiState>;
    readonly test: (request: AiTestRequest) => Effect.Effect<AiTestAnswer, AiError>;
    readonly models: (request: AiModelsRequest) => Effect.Effect<AiModels, AiError>;
    readonly save: (
      request: AiConnectionSaveRequest,
    ) => Effect.Effect<AiConnectionSaveAnswer, AiWriteError>;
    readonly remove: (request: AiConnectionRemoveRequest) => Effect.Effect<AiState, AiWriteError>;
    readonly signIn: (request: AiSignInRequest) => Effect.Effect<AiSignInAnswer, AiError>;
    readonly complete: (request: AiCompleteRequest) => Effect.Effect<AiCompleteAnswer, AiError>;
    /** `localOnly` fails with `not_local` unless the connection counts as Local right now. */
    readonly open: (
      connectionId: string,
      options: { readonly localOnly: boolean },
    ) => Effect.Effect<AiReach, AiError>;
    /** Only for private chat, which connects from a place of its own. Others use `open`. */
    readonly privateTarget: (connectionId: string) => Effect.Effect<AiPrivateTarget, AiError>;
    /** The server behind each connection that has one. */
    readonly servers: Effect.Effect<ReadonlyMap<string, string | undefined>>;
    /** Tells which of two models on this connection is the newer one. */
    readonly isNewer: (
      connectionId: string,
    ) => Effect.Effect<(candidate: string, current: string) => boolean>;
    /** After a connection, its models or its families may have changed. */
    readonly changes: Stream.Stream<void>;
  }
>()("t3/ai/AiConnections") {}

const CLAUDE = ProviderDriverKind.make("claudeAgent");
const CODEX = ProviderDriverKind.make("codex");
/** Listed model names an instance carries itself; a longer list would travel with every snapshot. */
const MAX_CARRIED_MODELS = 50;
const MODELS_KEPT_MS = 60 * 60 * 1000;
const FAMILIES_ASKED_EVERY = "1 hour";
const COMPLETIONS_AT_ONCE = 4;
/** Claude Code's status takes a new process, so without a changed sign-in it is asked this often. */
const CLAUDE_STATUS_EVERY_MS = 10_000;
/** A server whose routes did not all answer is tried again after this. */
const PROBE_AGAIN_MS = 30_000;

interface Checked {
  /** The server and key this was found with; anything else makes it worthless. */
  readonly about: string;
  readonly state: "ready" | "key_rejected" | "unreachable";
  readonly detail?: string;
  readonly at: number;
  readonly models: AiModels;
}

const aboutOf = (source: AiSource) =>
  `${source.address?.base ?? ""}\n${source.key ?? ""}\n${String(source.keyAllowed)}`;

/** Everything a person can edit about a connection. */
const editsOf = (source: AiSource, record: StoredConnection | undefined) =>
  JSON.stringify([
    aboutOf(source),
    source.name,
    source.api,
    statementOf(record, source.address?.server),
  ]);

const NO_MODELS: AiModels = { models: [], families: [] };

const detailOf = (error: AiError): Pick<Checked, "state" | "detail"> => {
  switch (error.code) {
    case "key_rejected":
      return { state: "key_rejected" };
    case "connection_refused":
      return { state: "unreachable", detail: `Connection refused, port ${error.subject ?? ""}` };
    case "wrong_api":
      return { state: "unreachable", detail: "Something answered, but it is not a model server" };
    case "address_insecure":
      return { state: "unreachable", detail: "The address is public and needs https" };
    default:
      return { state: "unreachable", detail: "No answer" };
  }
};

const statementOf = (record: StoredConnection | undefined, server: string | undefined) =>
  record?.statement !== undefined && record.statement.server === server
    ? record.statement.ownHardware
    : undefined;

const isLocal = (record: StoredConnection | undefined, server: string | undefined) =>
  statementOf(record, server) === true && record?.publicServer !== server;

/** What an own server was found to offer; undefined until all of its routes have answered. */
const offersOf = (record: StoredConnection | undefined, server: string | undefined) =>
  record?.offers?.server === server && record?.offers?.chat !== undefined
    ? record.offers
    : undefined;

/** Whether this server's routes still have to be tried. Claude Code's own say what they run. */
const needsProbe = ({ service = "custom", ...source }: AiSource, record?: StoredConnection) =>
  source.address !== undefined &&
  service === "custom" &&
  (source.backing === "generator" ||
    source.key === undefined ||
    statementOf(record, source.address.server) === true) &&
  offersOf(record, source.address.server) === undefined;

/** Its key stayed behind when it moved, and nobody has entered another one. */
const lacksKey = (source: AiSource, record: StoredConnection | undefined) =>
  record?.missing?.includes("key") === true && source.key === undefined && !source.keyUnread;

/** Without a key only an own server is worth a try; a known service always wants one. */
const isWorthAsking = (source: AiSource, record: StoredConnection | undefined) =>
  source.keyAllowed && (!lacksKey(source, record) || (source.service ?? "custom") === "custom");

/** What of a connection makes a hub read again. Its state comes and goes, so that is left out. */
const digestOf = (connections: ReadonlyArray<AiConnection>) =>
  NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify(
        connections.map(({ id, kind, service, name, place, address, keySetAt, uses }) => [
          id,
          kind,
          service,
          name,
          place,
          address,
          keySetAt,
          uses,
        ]),
      ),
    )
    .digest("base64url");

const usersOf = (id: string, file: AiFile, bots: ReadonlyArray<BotSummary>) => {
  const onPreset = new Set(file.presets.flatMap((preset) => preset.bots));
  const ownModel = new Map(
    file.ownModel.map(({ threadId, choice }) => [threadId, choice.connectionId]),
  );
  return [
    ...file.presets.filter(({ choice }) => choice.connectionId === id).map(({ name }) => name),
    ...bots
      .filter(
        (bot) =>
          !onPreset.has(bot.threadId) &&
          ((ownModel.get(bot.threadId) ?? bot.modelSelection.instanceId) === id ||
            bot.workerModel?.instanceId === id),
      )
      .map(({ name }) => name),
    ...(file.speak?.connectionId === id ? ["Speaks"] : []),
    ...(file.realtime?.connectionId === id ? ["Realtime"] : []),
  ].slice(0, 200);
};

const withVariable = (
  environment: ProviderInstanceConfig["environment"],
  name: string,
  value: string | undefined,
  sensitive: boolean,
) => [
  ...(environment ?? []).filter((variable) => variable.name !== name),
  ...(value === undefined ? [] : [{ name, value, sensitive }]),
];

const SERVICE_JOBS: Readonly<Record<Exclude<AiService, "custom">, ReadonlyArray<AiJob>>> = {
  anthropic: ["bots", "ask", "sorting"],
  openai: ["ask", "sorting"],
  openrouter: ["bots", "ask", "sorting"],
};
const KEY_NAMES = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"] as const;
const decodeObject = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const isSameRecord = Schema.toEquivalence(Schema.Unknown);
const AUTH_REFUSED = /\b401\b|authenticat|\/login|oauth token|credentials/i;

/** Said once at start: before, bots' model calls and text generators went through the proxy. */
const warnOfProxy = Effect.fnUntraced(function* (sources: ReadonlyArray<AiSource>) {
  const host = yield* HostProcess.Environment;
  const isBehindProxy = Object.entries(host).some(
    ([name, value]) => /^(https?|all)_proxy$/i.test(name) && value?.trim(),
  );
  if (!isBehindProxy || !sources.some(({ configured, address }) => configured && address)) return;
  yield* Effect.logWarning(
    "This server has a proxy in its environment, but AI connections with an address connect directly. One that can only be reached through the proxy will not answer.",
  );
});

const make = Effect.gen(function* () {
  const store = yield* AiStore;
  const keys = yield* KeyServers;
  const settingsService = yield* ServerSettingsService.ServerSettingsService;
  const secrets = yield* SecretResolver.SecretResolver;
  const botStore = yield* BotStore.BotStore;
  const sandbox = yield* BotSandbox;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const catalogs = yield* ModelCatalog.ModelCatalog;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scope = yield* Effect.scope;
  const services = yield* Effect.context<
    | FileSystem.FileSystem
    | Path.Path
    | ServerConfig.ServerConfig
    | ChildProcessSpawner.ChildProcessSpawner
  >();
  const completing = yield* Semaphore.make(COMPLETIONS_AT_ONCE);
  const checked = new Map<string, Checked>();
  const changed = yield* Effect.acquireRelease(PubSub.sliding<void>(1), PubSub.shutdown);
  const remember = Effect.fnUntraced(function* (id: string, next: Checked) {
    const before = checked.get(id);
    checked.set(id, next);
    if (next.state === "ready" && !isSameRecord(before?.models, next.models))
      yield* PubSub.publish(changed, undefined);
  });
  const checking = new Map<string, Fiber.Fiber<void>>();
  /** Unreachable ones being asked again. A state read doesn't wait for these. */
  const retrying = new Set<string>();
  /** When a connection's routes were last tried without an answer from all of them. */
  const probeFailed = new Map<string, number>();
  const codexSignIns = new Map<string, CodexSignIn>();
  const claudeWaiting = new Set<string>();
  /** The sign-in a service refused, by the time Claude Code wrote it. */
  const refusedSignIn = new Map<string, number | undefined>();
  const claudeAsked = new Map<
    string,
    { readonly signIn: number | undefined; readonly at: number }
  >();

  const settingsNow = settingsService.getSettings.pipe(Effect.orDie);
  const botsNow = botStore.list.pipe(Effect.orElseSucceed((): ReadonlyArray<BotSummary> => []));
  const nowMs = Effect.map(DateTime.now, DateTime.toEpochMillis);

  /** Reading a vault can ask the person to unlock it, so a request reads the key it needs only. */
  const allSources = (settings: ServerSettings, secretOf?: string) =>
    readSources(
      settings,
      (id) => (reference) =>
        id === secretOf
          ? secrets.read([reference]).pipe(Effect.map(([value]) => value))
          : Effect.undefined,
    ).pipe(Effect.provideService(KeyServers, keys), Effect.provideContext(services));

  // Every key and address is known before the first change can move one.
  yield* settingsNow.pipe(
    Effect.flatMap((settings) => allSources(settings)),
    Effect.tap(warnOfProxy),
    Effect.andThen(keys.imported),
  );

  const view = Effect.fnUntraced(function* (secretOf?: string) {
    const [settings, file, bots] = yield* Effect.all([settingsNow, store.file, botsNow]);
    const added = new Set(
      file.connections.filter(({ kind }) => kind !== undefined).map(({ id }) => id),
    );
    const sources = (yield* allSources(settings, secretOf)).filter(
      ({ id, configured }) =>
        configured ||
        added.has(id) ||
        bots.some(
          (bot) => bot.modelSelection.instanceId === id || bot.workerModel?.instanceId === id,
        ),
    );
    return { settings, file, bots, sources: sources.slice(0, 50) };
  });
  type View = Effect.Success<ReturnType<typeof view>>;
  const serversOf = ({ sources }: View) =>
    new Map(sources.map((source) => [source.id, serverBehind(source)]));

  const recordOf = (file: AiFile, id: string) => file.connections.find((entry) => entry.id === id);
  const withRecord = (file: AiFile, record: StoredConnection): AiFile => ({
    ...file,
    connections: [...file.connections.filter(({ id }) => id !== record.id), record],
  });
  const managedBy = (record: StoredConnection | undefined, source: AiSource) =>
    record?.managedBy ?? (source.serverConfig ? ("server_config" as const) : undefined);
  const kindOf = (record: StoredConnection | undefined, source: AiSource) =>
    record?.kind ?? source.kind;
  const nameOf = (source: AiSource) => {
    const driver =
      source.backing === "claude" ? (source.kind === "claude" ? "Claude" : undefined) : undefined;
    return (source.name?.trim() || driver || source.address?.host || source.id).slice(0, 60);
  };

  const catalogOf = Effect.fnUntraced(function* (driver: ProviderDriverKind) {
    const catalog = yield* catalogs.current(driver);
    if (driver !== CLAUDE) return catalog?.models ?? [];
    // Claude Code's own reading of the catalog, with the levels it really takes.
    const claude = resolveClaudeModelCatalog(catalog);
    return (catalog?.models ?? []).map((entry) => ({
      ...entry,
      capabilities:
        claude.models.find(({ model }) => model.slug === entry.slug)?.model.capabilities ??
        entry.capabilities,
    }));
  });

  /** What a server says about itself, with the key it was given. */
  const inspect = Effect.fn("AiConnections.inspect")(function* (server: ModelServer) {
    const catalog = yield* catalogOf(CLAUDE);
    const listed = yield* listModels(server).pipe(
      // Some gateways take messages and list nothing.
      Effect.catchIf(
        ({ code }) => code === "wrong_api",
        (error) =>
          offeredJobs(server, "/v1").pipe(
            Effect.flatMap(({ offers }) =>
              offers.jobs.length > 0
                ? Effect.succeed({ prefix: "/v1", listed: [] })
                : Effect.fail(error),
            ),
          ),
      ),
    );
    const models = describeModels(listed.listed, catalog);
    return {
      prefix: listed.prefix,
      models: { models, families: familiesOf(models, catalog) } satisfies AiModels,
    };
  });

  /** Looks the name up again and keeps what it found: a public address is Cloud from here on. */
  const located = Effect.fn("AiConnections.located")(function* (id: string, address: AiAddress) {
    const found = yield* lookUp(address.host);
    if (found === undefined)
      return yield* new AiError({ code: "connection_timeout", subject: address.host });
    const record = recordOf(yield* store.file, id);
    const wasPublic = record?.publicServer === address.server;
    if (statementOf(record, address.server) === true && wasPublic !== found.public) {
      yield* store
        .note((file) => {
          const current = recordOf(file, id);
          if (current === undefined) return Effect.succeed(file);
          const { publicServer: _previous, ...rest } = current;
          return Effect.succeed(
            withRecord(file, found.public ? { ...rest, publicServer: address.server } : rest),
          );
        })
        .pipe(Effect.andThen(announce()), Effect.ignore({ log: true }));
    }
    return found;
  });

  const serverFor = Effect.fnUntraced(function* (source: AiSource) {
    if (source.address === undefined) return yield* new AiError({ code: "wrong_api" });
    const found = yield* located(source.id, source.address);
    return { address: source.address, found, headers: source.headers } satisfies ModelServer;
  });

  const claudeInstance = Effect.fnUntraced(function* (input: {
    readonly id: string;
    readonly name: string;
    readonly address: AiAddress;
    readonly isAnthropic: boolean;
    readonly key: string | undefined;
    readonly models: AiModels;
  }) {
    const known = yield* catalogOf(CLAUDE);
    const carried = input.models.models.filter(
      ({ id }) => !known.some(({ slug, aliases }) => slug === id || aliases?.includes(id)),
    );
    return {
      driver: CLAUDE,
      displayName: input.name,
      enabled: true,
      environment: [
        { name: "ANTHROPIC_BASE_URL", value: input.address.base, sensitive: false },
        input.key === undefined
          ? { name: KEY_NAMES[1], value: NO_KEY, sensitive: false }
          : { name: KEY_NAMES[input.isAnthropic ? 0 : 1], value: input.key, sensitive: true },
      ],
      config: {
        // The usual folder's settings.json can name another address, which would win.
        homePath: path.join(config.stateDir, "ai-homes", input.id),
        customModels:
          carried.length > MAX_CARRIED_MODELS
            ? []
            : carried.map(({ id, name }) => ({ slug: id, name })),
      },
    } satisfies ProviderInstanceConfig;
  });

  const saveSettings = <A, E>(effect: Effect.Effect<A, E>) =>
    effect.pipe(Effect.mapError((cause) => new AiStoreWriteError({ cause })));

  /**
   * A server that was away when it was added is a text generator. Once it says it can run bots it
   * becomes a Claude Code instance under the same id; nothing uses it before that.
   */
  const learn = Effect.fn("AiConnections.learn")(function* (
    source: AiSource,
    server: ModelServer,
    prefix: string,
    models: AiModels,
  ) {
    const { offers, isRefused } = yield* offeredJobs(server, prefix);
    yield* store
      .note((file) =>
        Effect.gen(function* () {
          const now = (yield* view()).sources.find(({ id }) => id === source.id);
          // It moved on while it was asked.
          if (now?.address?.base !== server.address.base) return file;
          const { missing = [], ...record } = recordOf(file, source.id) ?? { id: source.id };
          const isFree = lacksKey(now, { ...record, missing }) && !isRefused;
          const left = isFree ? missing.filter((part) => part !== "key") : missing;
          const settings = yield* settingsNow;
          const generator = settings.textGenerators[ProviderInstanceId.make(source.id)];
          if (
            generator !== undefined &&
            record.kind !== undefined &&
            offers.jobs.includes("bots") &&
            usersOf(source.id, file, yield* botsNow).length === 0
          ) {
            yield* saveSettings(
              settingsService.updateProviderInstance(
                {
                  operation: "upsert",
                  instanceId: ProviderInstanceId.make(source.id),
                  instance: yield* claudeInstance({
                    id: source.id,
                    name: nameOf(source),
                    address: server.address,
                    isAnthropic: false,
                    key: source.key,
                    models,
                  }),
                },
                { textGenerators: { [ProviderInstanceId.make(source.id)]: null } },
              ),
            );
          }
          return withRecord(file, {
            ...record,
            ...(left.length === 0 ? {} : { missing: left }),
            offers: { server: server.address.server, ...offers },
          });
        }),
      )
      .pipe(Effect.andThen(announce()), Effect.ignore({ log: true }));
    if (isRefused && lacksKey(source, recordOf(yield* store.file, source.id)))
      return yield* new AiError({ code: "key_rejected" });
  });

  const check = Effect.fn("AiConnections.check")(function* (source: AiSource) {
    const outcome = yield* Effect.gen(function* () {
      const server = yield* serverFor(source);
      const { prefix, models } = yield* inspect(server);
      const record = recordOf(yield* store.file, source.id);
      if (needsProbe(source, record) || lacksKey(source, record))
        yield* learn(source, server, prefix, models).pipe(
          Effect.andThen(Effect.sync(() => probeFailed.delete(source.id))),
          // The list did answer, so the connection works; only its jobs stay unknown.
          Effect.catchIf(
            ({ code }) => code !== "key_rejected",
            () => Effect.map(nowMs, (at) => probeFailed.set(source.id, at)),
          ),
        );
      return models;
    }).pipe(Effect.result);
    const at = yield* nowMs;
    const about = aboutOf(source);
    if (outcome._tag === "Failure") {
      yield* remember(source.id, {
        about,
        at,
        models: NO_MODELS,
        ...detailOf(outcome.failure),
      });
      return yield* outcome.failure;
    }
    yield* remember(source.id, { about, at, models: outcome.success, state: "ready" });
    return outcome.success;
  });

  const needsCheck = (file: AiFile, source: AiSource, now: number) => {
    const record = recordOf(file, source.id);
    if (source.address === undefined || source.keyUnread || !isWorthAsking(source, record))
      return false;
    const known = checked.get(source.id);
    if (known?.about !== aboutOf(source)) return true;
    // A server that was off can be back, and nobody has to save it again for that.
    if (known.state === "unreachable") return now - known.at >= PROBE_AGAIN_MS;
    return (
      known.state === "ready" &&
      needsProbe(source, record) &&
      now - (probeFailed.get(source.id) ?? Number.NEGATIVE_INFINITY) >= PROBE_AGAIN_MS
    );
  };

  const snapshotOf = (all: ReadonlyArray<ServerProvider>, id: string) =>
    all.find(({ instanceId }) => instanceId === id);

  const planState = (id: string, provider: ServerProvider | undefined): AiConnection["state"] =>
    provider?.auth.status === "authenticated" && !refusedSignIn.has(id)
      ? "signed_in"
      : provider?.auth.status === "unauthenticated" || refusedSignIn.has(id)
        ? "signed_out"
        : "unchecked";

  const usesOf = (
    source: AiSource,
    record: StoredConnection | undefined,
    sandboxed: boolean,
  ): ReadonlyArray<AiJob> => {
    if (source.kind === "claude")
      return [...(sandboxed ? [] : (["bots"] as const)), "ask", "sorting"];
    if (source.kind === "chatgpt") return ["ask"];
    if (source.backing === "other") return ["bots"];
    const server = source.address?.server;
    const offered = record?.offers?.server === server ? (record?.offers?.jobs ?? []) : [];
    const runs =
      source.backing === "claude"
        ? (["bots", "ask", "sorting"] as const)
        : // One from before connections was already in use for text.
          record?.kind === undefined
          ? (["ask", "sorting"] as const)
          : offered.filter((job) => job === "ask" || job === "sorting");
    return [
      ...runs,
      // Private chat speaks chat completions only.
      ...(isLocal(record, server) && offersOf(record, server)?.chat === true
        ? (["private"] as const)
        : []),
      // Dictation goes from the hub straight to the server, which gets no key from here.
      ...(source.kind === "server" && offered.includes("listen") ? (["listen"] as const) : []),
    ];
  };

  const describe = Effect.fnUntraced(function* (
    { file, bots }: View,
    source: AiSource,
    snapshots: ReadonlyArray<ServerProvider>,
    sandboxed: boolean,
  ) {
    const record = recordOf(file, source.id);
    const server = source.address?.server;
    const statement = statementOf(record, server);
    const kind = kindOf(record, source);
    const managed = managedBy(record, source);
    const snapshot = snapshotOf(snapshots, source.id);
    const found = checked.get(source.id);
    const isCurrent = source.keyUnread
      ? found?.about.startsWith(`${source.address?.base ?? ""}\n`)
      : found?.about === aboutOf(source);
    const current = isCurrent ? found : undefined;
    const isPlan = source.kind === "claude" || source.kind === "chatgpt";
    const isService = source.service !== undefined && source.service !== "custom";
    const missingKey =
      !source.keyAllowed || (lacksKey(source, record) && current?.state !== "unreachable");
    const state: AiConnection["state"] = isPlan
      ? planState(source.id, snapshot)
      : source.backing === "other"
        ? snapshot?.status === "ready"
          ? "ready"
          : snapshot?.status === "error"
            ? "unreachable"
            : "unchecked"
        : missingKey
          ? "unchecked"
          : (current?.state ?? "unchecked");
    const detail = missingKey
      ? "The address changed. Enter the key again."
      : record?.missing?.includes("statement") && statement === undefined
        ? "The address changed. Say again what this server does."
        : (current?.detail ??
          (source.kind === "claude"
            ? "Subscription, through Claude Code"
            : source.kind === "chatgpt"
              ? "Subscription, through Codex"
              : statement === false
                ? "Passes requests on"
                : undefined));
    const keySetAt =
      source.key !== undefined && server !== undefined && source.keyAllowed
        ? yield* keys.tiedAt(source.key, server)
        : undefined;
    const service = kind === "key" ? (source.service ?? "custom") : undefined;
    return {
      id: source.id,
      kind,
      ...(service === undefined ? {} : { service }),
      name: nameOf(source),
      place: isLocal(record, server) ? "local" : "cloud",
      placeStated: isPlan || isService || statement !== undefined,
      ...(source.address === undefined || isService
        ? {}
        : { address: source.address.base.slice(0, 300) }),
      ...(managed === undefined ? {} : { managedBy: managed }),
      ...(keySetAt === undefined ? {} : { keySetAt }),
      state,
      ...(detail === undefined ? {} : { detail: detail.slice(0, 200) }),
      uses: usesOf(source, record, sandboxed),
      usedBy: usersOf(source.id, file, bots),
    } satisfies AiConnection;
  });

  const stateOf = Effect.fnUntraced(function* (current: View) {
    const [snapshots, sandboxed] = yield* Effect.all([providers.getProviders, sandbox.enabled]);
    const connections = yield* Effect.forEach(current.sources, (source) =>
      describe(current, source, snapshots, sandboxed),
    );
    const { revision, usedFor, speak, realtime } = current.file;
    const servers = serversOf(current);
    const shown = <Entry extends StoredPreset | StoredOwnModel>(entry: Entry): Entry => ({
      ...entry,
      unattended: isUnattended(entry, servers.get(entry.choice.connectionId)),
    });
    return {
      revision,
      connections,
      presets: current.file.presets.map(shown),
      ownModel: current.file.ownModel.map(shown),
      usedFor,
      speak,
      realtime,
    } satisfies AiState;
  });

  /** Tries what was not tried yet, and waits a little for it. Slower ones finish on their own. */
  const refresh = Effect.fnUntraced(function* ({ file, sources }: View) {
    const now = yield* nowMs;
    for (const source of sources) {
      if (!needsCheck(file, source, now) || checking.has(source.id)) continue;
      const known = checked.get(source.id);
      if (known?.about === aboutOf(source) && known.state === "unreachable")
        retrying.add(source.id);
      const fiber = yield* check(source).pipe(
        Effect.ignore,
        Effect.ensuring(
          Effect.sync(() => {
            checking.delete(source.id);
            retrying.delete(source.id);
          }),
        ),
        Effect.forkIn(scope),
      );
      checking.set(source.id, fiber);
    }
    const local = sources.flatMap((source) =>
      source.address !== undefined &&
      statementOf(recordOf(file, source.id), source.address.server) === true
        ? [located(source.id, source.address).pipe(Effect.ignore)]
        : [],
    );
    const first = [...checking].flatMap(([id, fiber]) =>
      retrying.has(id) ? [] : [Fiber.await(fiber)],
    );
    yield* Effect.all([...local, ...first], {
      concurrency: "unbounded",
      discard: true,
    }).pipe(Effect.timeoutOption("3 seconds"));
  });

  const announce = Effect.fn("AiConnections.announce")(function* () {
    const digest = Effect.map(Effect.flatMap(view(), stateOf), ({ connections }) =>
      digestOf(connections),
    );
    if ((yield* digest) === (yield* store.file).announced) return;
    yield* store.announce((file) =>
      Effect.map(digest, (announced) =>
        announced === file.announced ? file : { ...file, announced },
      ),
    );
  });

  const state = Effect.gen(function* () {
    yield* refresh(yield* view());
    const current = yield* view();
    const shown = yield* stateOf(current);
    if (digestOf(shown.connections) === current.file.announced) return shown;
    yield* announce().pipe(Effect.ignore);
    return yield* stateOf(yield* view());
  }).pipe(Effect.withSpan("AiConnections.state"));

  const find = Effect.fnUntraced(function* (id: string, readSecret = false) {
    const current = yield* view(readSecret ? id : undefined);
    const source = current.sources.find((candidate) => candidate.id === id);
    if (source === undefined) return yield* new AiError({ code: "unknown_item" });
    return { ...current, source, record: recordOf(current.file, id) };
  });

  const test: AiConnections["Service"]["test"] = Effect.fn("AiConnections.test")(
    function* (request) {
      const saved =
        request.connectionId === undefined ? undefined : yield* find(request.connectionId, true);
      if (
        saved !== undefined &&
        saved.source.backing !== "claude" &&
        saved.source.backing !== "generator"
      )
        return yield* new AiError({
          code: saved.source.backing === "other" ? "managed_elsewhere" : "invalid",
        });
      const service =
        request.service ??
        (request.kind === "server" ? "custom" : (saved?.source.service ?? "custom"));
      const written =
        service !== "custom"
          ? SERVICE_ADDRESS[service]
          : (request.address ?? saved?.source.address?.base);
      if (written === undefined) return yield* new AiError({ code: "invalid" });
      const address = parseAddress(written);
      if (address === undefined) return yield* new AiError({ code: "address_invalid" });
      const found = yield* lookUp(address.host);
      if (found === undefined)
        return yield* new AiError({ code: "connection_timeout", subject: address.host });
      if (isInsecure(address, found)) return yield* new AiError({ code: "address_insecure" });

      const stored = saved?.source.key;
      const usesStored =
        request.key === undefined &&
        stored !== undefined &&
        saved?.source.keyAllowed === true &&
        saved.source.address?.server === address.server;
      const headers =
        request.key !== undefined
          ? keyHeaders(service === "anthropic", request.key.trim())
          : usesStored
            ? (saved?.source.headers ?? {})
            : {};
      const server = { address, found, headers };
      const { prefix, models } = yield* inspect(server);
      const hasKey = Object.keys(headers).length > 0;
      const keyState = !hasKey
        ? stored === undefined
          ? ("none" as const)
          : ("left_out" as const)
        : (yield* provesKey(server, prefix, service === "openrouter" ? "/v1/key" : undefined))
          ? ("accepted" as const)
          : ("not_checked" as const);
      return {
        placeFixed: found.public || service !== "custom",
        keyState,
        ...(hasKey && address.server.startsWith("http:")
          ? { warning: "not_encrypted" as const }
          : {}),
        ...models,
      };
    },
  );

  const driverOf = (source: AiSource | undefined, snapshot: ServerProvider | undefined) =>
    snapshot?.driver ?? (source?.backing === "codex" ? CODEX : CLAUDE);

  const isNewer: AiConnections["Service"]["isNewer"] = Effect.fn("AiConnections.isNewer")(
    function* (connectionId) {
      const source = (yield* view()).sources.find(({ id }) => id === connectionId);
      const snapshot = snapshotOf(yield* providers.getProviders, connectionId);
      return isNewerIn(yield* catalogOf(driverOf(source, snapshot)));
    },
  );

  const servers = Effect.map(view(), serversOf);

  const planModels = Effect.fnUntraced(function* (
    source: AiSource,
    isWanted: (model: ServerProvider["models"][number]) => boolean = () => true,
  ) {
    const snapshot = snapshotOf(yield* providers.getProviders, source.id);
    const catalog = yield* catalogOf(driverOf(source, snapshot));
    const wanted = (snapshot?.models ?? []).filter(isWanted);
    const models = wanted.slice(0, 500).map((model) => {
      const effort = model.capabilities?.optionDescriptors?.find(({ id }) =>
        ["effort", "reasoningEffort"].includes(id),
      );
      return {
        id: model.slug.slice(0, 200),
        name: shortModelName(model.name),
        efforts:
          effort?.type === "select"
            ? effort.options
                .map(({ id }) => id)
                .filter((id) => !effort.promptInjectedValues?.includes(id))
                .slice(0, 10)
            : [],
      };
    });
    return { models, families: familiesOf(models, catalog) } satisfies AiModels;
  });

  const modelsOf = Effect.fnUntraced(function* (file: AiFile, source: AiSource) {
    if (source.address === undefined) return yield* planModels(source);
    if (!isWorthAsking(source, recordOf(file, source.id)))
      return yield* new AiError({ code: "key_rejected" });
    const known = checked.get(source.id);
    const listed =
      known?.about === aboutOf(source) &&
      known.state === "ready" &&
      (yield* nowMs) - known.at < MODELS_KEPT_MS
        ? known.models
        : yield* check(source);
    if (listed.models.length === 0 && source.backing === "claude") return yield* planModels(source);
    const own = yield* planModels(source, (model) => model.isCustom);
    return { ...listed, models: onceEach(listed.models, own.models) };
  });

  const models: AiConnections["Service"]["models"] = Effect.fn("AiConnections.models")(function* ({
    connectionId,
  }) {
    const { file, source } = yield* find(connectionId, true);
    return yield* modelsOf(file, source).pipe(
      // This route has no code for a server that answers with something else.
      Effect.mapError((error) =>
        ["key_rejected", "connection_refused", "connection_timeout"].includes(error.code)
          ? error
          : new AiError({ code: "connection_timeout", subject: source.address?.host }),
      ),
    );
  });

  const homes = path.join(config.stateDir, "ai-homes");
  const freeId = Effect.fnUntraced(function* (
    settings: ServerSettings,
    file: AiFile,
    name: string,
  ) {
    const words = name
      .normalize("NFKD")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^[^a-z]+|-+$/g, "")
      .slice(0, 50);
    const base = words || "connection";
    const taken = new Set([
      // A removed connection leaves its folder, and its sign-in can still be in there.
      ...(yield* fs.readDirectory(homes).pipe(Effect.orElseSucceed(() => []))),
      ...Object.keys(deriveProviderInstanceConfigMap(settings)),
      ...Object.keys(settings.textGenerators),
      ...file.connections.map(({ id }) => id),
    ]);
    for (let count = 1; ; count++) {
      const id = count === 1 ? base : `${base}-${count}`;
      if (!taken.has(id)) return id;
    }
  });

  const savePlan = Effect.fn("AiConnections.savePlan")(function* (
    request: AiConnectionSaveRequest,
    current: View,
    source: AiSource | undefined,
  ) {
    if (
      request.address !== undefined ||
      request.key !== undefined ||
      request.service !== undefined ||
      request.ownHardware !== undefined
    )
      return yield* new AiError({ code: "invalid" });
    const driver = request.kind === "claude" ? CLAUDE : CODEX;
    const usual = defaultInstanceIdForDriver(driver);
    const all = yield* allSources(current.settings);
    const isUsualFree =
      !current.sources.some(({ id }) => id === usual) &&
      all.some(({ id, kind }) => id === usual && kind === request.kind);
    const id =
      source?.id ??
      (isUsualFree ? usual : yield* freeId(current.settings, current.file, request.name));
    const instanceId = ProviderInstanceId.make(id);
    const existing = deriveProviderInstanceConfigMap(current.settings)[instanceId];
    const instance: ProviderInstanceConfig = existing ?? {
      driver,
      // A second account needs a folder of its own, or the two would share one sign-in.
      config: { homePath: path.join(config.stateDir, "ai-homes", id) },
    };
    if (source === undefined || source.name !== request.name)
      yield* saveSettings(
        settingsService.updateProviderInstance({
          operation: "upsert",
          instanceId,
          instance: { ...instance, displayName: request.name, enabled: true },
        }),
      );
    return withRecord(current.file, { ...recordOf(current.file, id), id, kind: request.kind });
  });

  /** Everything about a save that takes the network. It writes nothing, so nobody waits for it. */
  const askServer = Effect.fn("AiConnections.askServer")(function* ({
    request,
    current: { file },
    source,
  }: Wanted) {
    const record = source === undefined ? undefined : recordOf(file, source.id);
    const managed = source === undefined ? undefined : managedBy(record, source);
    const fromHub = request.managedBy === "local_models";
    const sourceService = source === undefined ? undefined : (source.service ?? "custom");
    const service =
      request.kind === "server" ? ("custom" as const) : (request.service ?? sourceService);
    if (service === undefined || (request.kind === "server" && request.service !== undefined))
      return yield* new AiError({ code: "invalid" });
    if (service !== "custom" && (request.address !== undefined || request.ownHardware != null))
      return yield* new AiError({ code: "invalid" });
    const written =
      service === "custom"
        ? (request.address ??
          (sourceService === service || request.kind === "server"
            ? source?.address?.base
            : undefined))
        : SERVICE_ADDRESS[service];
    if (written === undefined) return yield* new AiError({ code: "invalid" });
    const address = parseAddress(written);
    if (address === undefined) return yield* new AiError({ code: "address_invalid" });
    const before = source?.address;
    const isMoved = before !== undefined && before.base !== address.base;
    if (isMoved && managed !== undefined && !(fromHub && managed === "local_models"))
      return yield* new AiError({ code: "managed_elsewhere" });

    const key = request.key?.trim() || undefined;
    if (source === undefined && request.kind === "key" && service !== "custom" && key === undefined)
      return yield* new AiError({ code: "invalid" });
    if (managed === "server_config" && key !== undefined) {
      // The key itself stays in the server's file; entering it here says where it belongs.
      if (key !== source?.key) return yield* new AiError({ code: "key_rejected" });
    }

    const found = yield* lookUp(address.host);
    if (found !== undefined && isInsecure(address, found))
      return yield* new AiError({ code: "address_insecure" });

    const isOtherServer = before !== undefined && before.server !== address.server;
    const hadKey = source?.key !== undefined || record?.missing?.includes("key") === true;
    const losesKey = isOtherServer && source?.key !== undefined && key === undefined;
    const keptKey = isOtherServer || source?.keyAllowed === false ? undefined : source?.key;
    const usedKey = key ?? keptKey;
    const previousStatement = statementOf(record, before?.server);
    const losesStatement =
      isOtherServer && previousStatement !== undefined && request.ownHardware === undefined;
    const cleared =
      isOtherServer &&
      [...file.presets, ...file.ownModel].some(
        (entry) => entry.choice.connectionId === source?.id && isUnattended(entry, before.server),
      );

    const name = fromHub && source !== undefined ? nameOf(source) : request.name;
    const statement =
      request.ownHardware === undefined
        ? isOtherServer
          ? undefined
          : previousStatement
        : (request.ownHardware ?? undefined);
    const stillMissing = [
      ...(usedKey === undefined && hadKey && (losesKey || record?.missing?.includes("key"))
        ? (["key"] as const)
        : []),
      ...(request.ownHardware === undefined &&
      statement === undefined &&
      (losesStatement || record?.missing?.includes("statement"))
        ? (["statement"] as const)
        : []),
    ];
    // Tied again is enough for the same key: a vault's reference stays instead of a copy.
    const isSameKey = key === undefined || key === source?.key;
    const changesSettings =
      source === undefined || isMoved || !isSameKey || name !== nameOf(source) || losesKey;

    // Only an address that can be reached can say what it offers.
    const server =
      found === undefined || stillMissing.includes("key")
        ? undefined
        : {
            address,
            found,
            headers:
              key === undefined && !isOtherServer
                ? (source?.headers ?? {})
                : usedKey === undefined
                  ? {}
                  : keyHeaders(service === "anthropic", usedKey),
          };
    const inspected =
      server !== undefined && (source === undefined || isMoved || !isSameKey)
        ? yield* inspect(server).pipe(Effect.option)
        : Option.none();
    const learned =
      server === undefined || Option.isNone(inspected)
        ? undefined
        : service === "custom"
          ? yield* offeredJobs(server, inspected.value.prefix).pipe(
              Effect.map(({ offers }) => offers),
              Effect.orElseSucceed(() => undefined),
            )
          : { jobs: SERVICE_JOBS[service] };
    const offers =
      learned !== undefined
        ? { server: address.server, ...learned }
        : isOtherServer
          ? undefined
          : record?.offers;

    return {
      address,
      key,
      name,
      service,
      managed,
      found,
      inspected,
      learned,
      offers,
      statement,
      stillMissing,
      isMoved,
      isSameKey,
      changesSettings,
      losesKey,
      losesStatement,
      cleared,
    };
  });

  const writeServer = Effect.fn("AiConnections.writeServer")(function* (
    { request, current, source }: Wanted,
    asked: Effect.Success<ReturnType<typeof askServer>>,
  ) {
    const { file, settings } = current;
    const { address, key, name, service, managed, found, inspected, learned, offers } = asked;
    const { statement, stillMissing, isMoved, isSameKey, changesSettings } = asked;
    const { losesKey, losesStatement, cleared } = asked;
    const record = source === undefined ? undefined : recordOf(file, source.id);
    const id = source?.id ?? (yield* freeId(settings, file, request.name));

    // Also the same key as before: entering it again is what says that it belongs here now.
    if (key !== undefined) yield* keys.tie(key, address.server);
    if (changesSettings && !(managed === "server_config" && name === (source && nameOf(source)))) {
      const instanceId = ProviderInstanceId.make(id);
      const existing = settings.providerInstances[instanceId];
      const generator = settings.textGenerators[instanceId];
      // Anthropic and OpenRouter speak Claude Code's language, so they run bots before any answer.
      const runsBots =
        source?.backing === "claude" ||
        (source === undefined &&
          (service === "anthropic" ||
            service === "openrouter" ||
            learned?.jobs.includes("bots") === true));
      if (runsBots) {
        const base =
          source === undefined
            ? yield* claudeInstance({
                id,
                name,
                address,
                isAnthropic: service === "anthropic",
                key,
                models: Option.match(inspected, {
                  onNone: () => NO_MODELS,
                  onSome: (value) => value.models,
                }),
              })
            : { ...(existing ?? { driver: CLAUDE }), displayName: name };
        let environment = base.environment;
        if (source !== undefined && managed !== "server_config") {
          if (isMoved)
            environment = withVariable(environment, "ANTHROPIC_BASE_URL", address.base, false);
          if (!isSameKey || losesKey) {
            for (const keyName of [...KEY_NAMES, "ANTHROPIC_CUSTOM_HEADERS"])
              environment = withVariable(environment, keyName, undefined, true);
            environment =
              key === undefined
                ? withVariable(environment, KEY_NAMES[1], NO_KEY, false)
                : withVariable(environment, KEY_NAMES[service === "anthropic" ? 0 : 1], key, true);
          }
        }
        yield* saveSettings(
          settingsService.updateProviderInstance({
            operation: "upsert",
            instanceId,
            instance: { ...base, ...(environment === undefined ? {} : { environment }) },
          }),
        );
      } else {
        const prefix = Option.match(inspected, {
          onNone: () => source?.api.prefix ?? "/v1",
          onSome: (value) => value.prefix,
        });
        yield* saveSettings(
          settingsService.updateSettings({
            textGenerators: {
              [instanceId]: {
                kind: generator?.kind ?? "openaiCompatible",
                label: name,
                baseUrl:
                  isMoved || generator === undefined
                    ? `${address.base}${prefix}`
                    : generator.baseUrl,
                apiKey:
                  (isSameKey ? undefined : key) ??
                  (losesKey || generator === undefined || generator.apiKey === ""
                    ? ""
                    : typeof generator.apiKey === "string"
                      ? SECRET_REDACTED
                      : generator.apiKey),
                enabled: true,
              },
            },
          }),
        );
      }
    }
    if (Option.isSome(inspected)) {
      const saved = (yield* view(id)).sources.find((candidate) => candidate.id === id);
      if (saved !== undefined)
        yield* remember(id, {
          about: aboutOf(saved),
          state: "ready",
          at: yield* nowMs,
          models: inspected.value.models,
        });
    }

    const next: StoredConnection = {
      id,
      ...(record?.kind !== undefined || source === undefined
        ? { kind: record?.kind ?? request.kind }
        : {}),
      ...(request.managedBy !== undefined || record?.managedBy !== undefined
        ? { managedBy: "local_models" as const }
        : {}),
      ...(statement === undefined
        ? {}
        : { statement: { server: address.server, ownHardware: statement } }),
      ...(statement === true && found?.public === true ? { publicServer: address.server } : {}),
      ...(stillMissing.length === 0 ? {} : { missing: stillMissing }),
      ...(offers === undefined ? {} : { offers }),
    };
    const loosened = <Entry extends StoredPreset | StoredOwnModel>(entry: Entry): Entry =>
      entry.choice.connectionId === id ? { ...entry, unattended: false } : entry;
    const isUnchanged = record !== undefined && isSameRecord(record, next);
    const changed =
      !changesSettings && (isUnchanged || (record === undefined && Object.keys(next).length === 1))
        ? file
        : {
            ...withRecord(file, next),
            ...(cleared
              ? { presets: file.presets.map(loosened), ownModel: file.ownModel.map(loosened) }
              : {}),
          };
    return {
      id,
      file: changed,
      dropped: [
        ...(losesKey ? (["key"] as const) : []),
        ...(losesStatement ? (["place"] as const) : []),
        ...(cleared ? (["unattended"] as const) : []),
      ],
    };
  });

  /** The request with what it is about, or why it can't be. */
  const wantedFrom = Effect.fnUntraced(function* (request: AiConnectionSaveRequest, file: AiFile) {
    const id =
      request.managedBy === "local_models"
        ? file.connections.find(({ managedBy }) => managedBy === "local_models")?.id
        : request.id;
    const current = { ...(yield* view(id)), file };
    const source = current.sources.find((candidate) => candidate.id === id);
    if (request.id !== undefined && source === undefined)
      return yield* new AiError({ code: "unknown_item" });
    if (source?.backing === "other") return yield* new AiError({ code: "managed_elsewhere" });
    if (source !== undefined && kindOf(recordOf(file, source.id), source) !== request.kind)
      return yield* new AiError({ code: "invalid" });
    const isRenamed = !(request.managedBy === "local_models" && source !== undefined);
    const name = request.name.trim();
    if (!name) return yield* new AiError({ code: "invalid" });
    const same = current.sources.find(
      (other) => other.id !== source?.id && nameOf(other).toLowerCase() === name.toLowerCase(),
    );
    if (isRenamed && same !== undefined)
      return yield* new AiError({ code: "name_taken", subject: nameOf(same) });
    return { request: { ...request, name }, current, source };
  });
  type Wanted = Effect.Success<ReturnType<typeof wantedFrom>>;

  /** Undefined when the engine learned something about the connection while its server was asked. */
  const tryToSave = Effect.fn("AiConnections.tryToSave")(function* (
    request: AiConnectionSaveRequest,
  ) {
    const file = yield* store.file;
    const wanted = yield* wantedFrom(request, file);
    const asked = yield* askServer(wanted);
    const id = wanted.source?.id;
    return yield* store.change(request.revision, (now) =>
      Effect.gen(function* () {
        if (id !== undefined && !isSameRecord(recordOf(file, id), recordOf(now, id)))
          return [undefined, now] as const;
        const again = yield* wantedFrom(request, now);
        // The settings page raises no revision while somebody's save waits for a server.
        const [before, after] = [wanted.source, again.source].map(
          (source) => source && editsOf(source, recordOf(now, source.id)),
        );
        if (before !== after) return yield* new AiChangedElsewhereError();
        const { file: next, ...saved } = yield* writeServer(again, asked);
        return [saved, next] as const;
      }),
    );
  });

  const save: AiConnections["Service"]["save"] = Effect.fn("AiConnections.save")(
    function* (request) {
      let saved: { readonly id?: string; readonly dropped: AiConnectionSaveAnswer["dropped"] };
      if (request.kind === "claude" || request.kind === "chatgpt")
        saved = yield* store.change(request.revision, (file) =>
          Effect.gen(function* () {
            const wanted = yield* wantedFrom(request, file);
            const next = yield* savePlan(wanted.request, wanted.current, wanted.source);
            return [{ dropped: [] }, next] as const;
          }),
        );
      else {
        // Before the server is asked: an old form gets its answer at once.
        if (!(yield* store.accepts(request.revision))) return yield* new AiChangedElsewhereError();
        const done = (yield* tryToSave(request)) ?? (yield* tryToSave(request));
        if (done === undefined) return yield* new AiChangedElsewhereError();
        saved = done;
      }
      const { id, dropped } = saved;
      // A Save is a person waiting, so what is still open is asked again at once.
      if (id !== undefined) {
        probeFailed.delete(id);
        if (recordOf(yield* store.file, id)?.missing?.includes("key")) checked.delete(id);
      }
      yield* PubSub.publish(changed, undefined);
      return { state: yield* state, dropped };
    },
  );

  const remove: AiConnections["Service"]["remove"] = Effect.fn("AiConnections.remove")(
    function* (request) {
      yield* store.change(request.revision, (file) =>
        Effect.gen(function* () {
          const current = { ...(yield* view()), file };
          const source = current.sources.find(({ id }) => id === request.id);
          if (source === undefined) return yield* new AiError({ code: "unknown_item" });
          const managed = managedBy(recordOf(file, source.id), source);
          if (managed !== request.managedBy)
            return yield* new AiError({ code: "managed_elsewhere" });
          const users = usersOf(source.id, file, current.bots);
          if (users.length > 0)
            return yield* new AiError({ code: "connection_in_use", subject: users.join(", ") });
          const instanceId = ProviderInstanceId.make(source.id);
          const instance = deriveProviderInstanceConfigMap(current.settings)[instanceId];
          yield* saveSettings(
            source.backing === "generator"
              ? settingsService.updateSettings({ textGenerators: { [instanceId]: null } })
              : instance !== undefined && source.id === defaultInstanceIdForDriver(instance.driver)
                ? // It comes back by itself when it is only left out of the settings.
                  settingsService.updateProviderInstance({
                    operation: "upsert",
                    instanceId,
                    instance: {
                      ...instance,
                      enabled: false,
                      environment: (instance.environment ?? []).filter(
                        ({ sensitive }) => !sensitive,
                      ),
                    },
                  })
                : settingsService.updateProviderInstance({ operation: "remove", instanceId }),
          );
          checked.delete(source.id);
          probeFailed.delete(source.id);
          return [
            undefined,
            { ...file, connections: file.connections.filter(({ id }) => id !== source.id) },
          ] as const;
        }),
      );
      yield* PubSub.publish(changed, undefined);
      return yield* state;
    },
  );

  const planPhase = Effect.fnUntraced(function* (id: string) {
    const provider = snapshotOf(yield* providers.getProviders, id);
    return { phase: planState(id, provider) === "signed_in" ? "signed_in" : "signed_out" } as const;
  });
  const askAgain = Effect.fnUntraced(function* (id: string) {
    const instanceId = ProviderInstanceId.make(id);
    yield* (yield* instances.getInstance(instanceId))?.invalidateCaches ?? Effect.void;
    yield* providers.refreshInstance(instanceId);
  });

  const claudeSignIn = Effect.fn("AiConnections.claudeSignIn")(function* (
    id: string,
    instance: ProviderInstanceConfig,
    action: AiSignInRequest["action"],
  ) {
    const signIn = yield* claudeSignInTime(instance);
    if (refusedSignIn.has(id) && signIn !== refusedSignIn.get(id)) refusedSignIn.delete(id);
    if (action === "start") {
      claudeWaiting.add(id);
      return { phase: "waiting", ...(yield* claudeCommand(instance)) } as const;
    }
    if (action === "sign_out") yield* claudeSignOut(instance);
    if (action !== "check") claudeWaiting.delete(id);
    const asked = claudeAsked.get(id);
    const at = yield* nowMs;
    if (
      action === "sign_out" ||
      asked === undefined ||
      asked.signIn !== signIn ||
      at - asked.at >= CLAUDE_STATUS_EVERY_MS
    ) {
      claudeAsked.set(id, { signIn, at });
      yield* askAgain(id);
    }
    const now = yield* planPhase(id);
    if (now.phase === "signed_in") claudeWaiting.delete(id);
    return claudeWaiting.has(id) ? ({ phase: "waiting" } as const) : now;
  });

  const codexSignIn = Effect.fn("AiConnections.codexSignIn")(function* (
    id: string,
    instance: ProviderInstanceConfig,
    action: AiSignInRequest["action"],
  ) {
    const running = codexSignIns.get(id);
    const end = Effect.suspend(() => {
      codexSignIns.delete(id);
      return running?.close ?? Effect.void;
    });
    if (action === "start") {
      yield* end;
      const started = yield* startCodexSignIn(instance, scope);
      codexSignIns.set(id, started);
      return started.shown;
    }
    if (action === "sign_out") yield* end.pipe(Effect.andThen(codexSignOut(instance)));
    else if (action === "cancel") yield* end;
    else if (running !== undefined) {
      const outcome = yield* running.outcome;
      if (outcome === undefined) {
        if (DateTime.isGreaterThan(running.expiresAt, yield* DateTime.now)) return running.shown;
        yield* end;
        return yield* new AiError({ code: "sign_in_expired" });
      }
      yield* end;
      if (!outcome) return yield* new AiError({ code: "sign_in_failed" });
    } else return yield* planPhase(id);
    if (action !== "cancel") yield* askAgain(id);
    return yield* planPhase(id);
  });

  const signIn: AiConnections["Service"]["signIn"] = Effect.fn("AiConnections.signIn")(function* ({
    connectionId,
    action,
  }) {
    const { settings, source } = yield* find(connectionId);
    const instance =
      deriveProviderInstanceConfigMap(settings)[ProviderInstanceId.make(connectionId)];
    if (instance === undefined || (source.kind !== "claude" && source.kind !== "chatgpt"))
      return yield* new AiError({ code: "unknown_item" });
    return yield* (source.kind === "claude" ? claudeSignIn : codexSignIn)(
      connectionId,
      instance,
      action,
    );
  }, Effect.provideContext(services));

  const asObject = (text: string) => {
    const bare = text.replace(/^```(?:json)?\s*|\s*```$/g, "");
    return Option.isSome(decodeObject(bare)) ? bare : undefined;
  };

  const throughTool = Effect.fnUntraced(function* (
    source: AiSource,
    request: AiCompleteRequest,
    model: string,
  ) {
    const instance = yield* instances.getInstance(ProviderInstanceId.make(source.id));
    if (instance === undefined)
      return yield* new AiError({ code: "model_down", subject: nameOf(source) });
    const wantsObject = request.json ? "\n\nThe answer must be one JSON object, as text." : "";
    const reply = yield* instance.textGeneration
      .generateStructured({
        operation: "aiComplete",
        cwd: config.stateDir,
        prompt: `${request.system}${wantsObject}\n\n${request.text}`.trim(),
        outputSchema: Schema.Struct({ answer: Schema.String }),
        modelSelection: {
          instanceId: ProviderInstanceId.make(source.id),
          model,
          ...(request.choice.effort === undefined
            ? {}
            : {
                options: [
                  {
                    id: source.backing === "codex" ? "reasoningEffort" : "effort",
                    value: request.choice.effort,
                  },
                ],
              }),
        },
      })
      .pipe(Effect.result);
    if (reply._tag === "Success") return reply.success.answer.trim();
    if (AUTH_REFUSED.test(reply.failure.detail)) {
      if (source.kind === "claude") {
        const { settings } = yield* view();
        const saved = deriveProviderInstanceConfigMap(settings)[ProviderInstanceId.make(source.id)];
        if (saved !== undefined)
          refusedSignIn.set(
            source.id,
            yield* claudeSignInTime(saved).pipe(Effect.provideContext(services)),
          );
      }
      return yield* new AiError({ code: "key_rejected" });
    }
    return yield* new AiError({ code: "model_down", subject: nameOf(source) });
  });

  const complete: AiConnections["Service"]["complete"] = Effect.fn("AiConnections.complete")(
    function* (request) {
      const { file, source, record } = yield* find(request.choice.connectionId, true).pipe(
        Effect.mapError(() => new AiError({ code: "invalid" })),
      );
      const name = nameOf(source);
      const down = new AiError({ code: "model_down", subject: name });
      const work = Effect.gen(function* () {
        const server = source.address === undefined ? undefined : yield* serverFor(source);
        if (
          request.localOnly === true &&
          (server === undefined ||
            server.found.public ||
            statementOf(record, server.address.server) !== true)
        )
          return yield* new AiError({ code: "not_local" });
        const list: AiModels = yield* modelsOf(file, source);
        const { family, model } = request.choice;
        const chosen =
          model !== undefined
            ? (findModel(list.models, model) ??
              // A server that lists nothing still answers for a model it has.
              (list.models.length === 0 ? { id: model, name: model.slice(0, 120) } : undefined))
            : list.families
                .filter((entry) => entry.family === family)
                .map(({ modelId, modelName }) => ({ id: modelId, name: modelName }))[0];
        const unavailable = new AiError({
          code: "model_unavailable",
          subject: model ?? family,
          connection: name,
        });
        if (chosen === undefined) return yield* unavailable;
        const refused = yield* (yield* CallPolicy).model({
          instanceId: ProviderInstanceId.make(source.id),
          driver: source.backing === "generator" ? "textGenerator" : source.backing,
          model: chosen.id,
        });
        if (Option.isSome(refused)) return yield* unavailable;
        let text: string;
        if (server === undefined) text = yield* throughTool(source, request, chosen.id);
        else {
          const reply = yield* answer(server, source.api, {
            model: chosen.id,
            effort: request.choice.effort,
            system: request.json
              ? `${request.system}\n\nAnswer with one JSON object and nothing else.`.trim()
              : request.system,
            text: request.text,
          });
          if ("status" in reply) {
            if (reply.status === 401 || reply.status === 403)
              return yield* new AiError({ code: "key_rejected" });
            if (reply.status === 429) return yield* new AiError({ code: "busy" });
            return yield* reply.status === 404 ? unavailable : down;
          }
          text = reply.text;
        }
        const wanted = request.json ? asObject(text) : text;
        if (wanted === undefined) return yield* down;
        return { text: wanted.slice(0, 64_000), modelName: chosen.name };
      }).pipe(
        Effect.catchIf(
          ({ code }) =>
            ["connection_refused", "connection_timeout", "wrong_api", "address_insecure"].includes(
              code,
            ),
          () => Effect.fail(down),
        ),
        Effect.timeoutOrElse({ duration: request.timeoutMs, orElse: () => Effect.fail(down) }),
      );
      const done = yield* completing.withPermitsIfAvailable(1)(work);
      return Option.isSome(done) ? done.value : yield* new AiError({ code: "busy" });
    },
  );

  const open: AiConnections["Service"]["open"] = Effect.fn("AiConnections.open")(function* (
    connectionId,
    { localOnly },
  ) {
    const { source, record } = yield* find(connectionId, true);
    if (source.address === undefined || !source.keyAllowed)
      return yield* new AiError({
        code: localOnly ? "not_local" : "model_down",
        subject: nameOf(source),
      });
    const { address } = source;
    const { found } = yield* serverFor(source);
    if (localOnly && (found.public || statementOf(record, address.server) !== true))
      return yield* new AiError({ code: "not_local" });
    const about = aboutOf(source);
    return {
      connectionId,
      name: nameOf(source),
      place: statementOf(record, address.server) === true && !found.public ? "local" : "cloud",
      api: source.api.kind,
      execute: Effect.fnUntraced(function* (request) {
        const now = yield* find(connectionId, true);
        if (localOnly && !isLocal(now.record, now.source.address?.server))
          return yield* new AiError({ code: "not_local" });
        if (aboutOf(now.source) !== about) return yield* new AiError({ code: "unknown_item" });
        return yield* sendTo(
          address,
          found,
          request.pipe(
            HttpClientRequest.prependUrl(address.base),
            HttpClientRequest.setHeaders(source.headers),
          ),
        );
      }),
    } satisfies AiReach;
  });

  const privateTarget: AiConnections["Service"]["privateTarget"] = Effect.fn(
    "AiConnections.privateTarget",
  )(function* (connectionId) {
    const { source, record } = yield* find(connectionId, true);
    // Before the key: at another address it is held back too, and that is not why this is refused.
    if (statementOf(record, source.address?.server) !== true)
      return yield* new AiError({ code: "not_local" });
    const down = new AiError({ code: "model_down", subject: nameOf(source) });
    if (source.address === undefined || !source.keyAllowed) return yield* down;
    if (offersOf(record, source.address.server)?.chat === false) return yield* down;
    const { address } = source;
    const server = yield* serverFor(source).pipe(Effect.mapError(() => down));
    const { found } = server;
    const [ip] = found.addresses;
    if (ip === undefined) return yield* down;
    if (isInsecure(address, found)) return yield* new AiError({ code: "address_insecure" });
    const url = new URL(address.base);
    const scheme = url.protocol === "https:" ? "https" : "http";
    const local = !found.public;
    const edits = editsOf(source, record);
    return {
      connectionId,
      name: nameOf(source),
      api: source.api.kind,
      scheme,
      host: address.host,
      port: Number(url.port) || (scheme === "https" ? 443 : 80),
      address: ip,
      basePath: `${url.pathname.replace(/\/+$/, "")}${source.api.prefix}`,
      key: source.key === undefined ? undefined : Redacted.make(source.key),
      local,
      readsPictures: (model) =>
        readsPictures(server, model).pipe(
          Effect.timeout("3 seconds"),
          Effect.orElseSucceed(() => false),
        ),
      stillHolds: Effect.gen(function* () {
        // A name that leads elsewhere by now can end Local; one without an answer ends nothing.
        yield* located(connectionId, address).pipe(Effect.ignore);
        const now = yield* find(connectionId, true);
        return (
          editsOf(now.source, now.record) === edits &&
          isLocal(now.record, now.source.address?.server) === local
        );
      }).pipe(Effect.orElseSucceed(() => false)),
    };
  });

  // "Latest" follows a server only if somebody asks it.
  yield* Effect.gen(function* () {
    const { file, sources } = yield* view();
    const followed = new Set(
      [...file.presets, ...file.ownModel].flatMap(({ choice }) =>
        choice.family === undefined ? [] : [choice.connectionId],
      ),
    );
    const asked = sources.filter(
      ({ id, address, keyAllowed, keyUnread }) =>
        followed.has(id) && address !== undefined && keyAllowed && !keyUnread,
    );
    yield* Effect.forEach(asked, (source) => check(source).pipe(Effect.ignore), { discard: true });
  }).pipe(Effect.delay(FAMILIES_ASKED_EVERY), Effect.forever, Effect.forkScoped);

  const settingsChanges = settingsService.streamChanges.pipe(
    Stream.map(({ providerInstances, textGenerators }) => ({ providerInstances, textGenerators })),
    Stream.changesWith(isSameRecord),
    Stream.map(constVoid),
  );
  const changes = Stream.mergeAll(
    [
      Stream.fromPubSub(changed),
      providers.streamChanges.pipe(Stream.map(constVoid)),
      settingsChanges,
    ],
    { concurrency: "unbounded" },
  );
  // The file can also have changed while this server was off.
  yield* Stream.merge(Stream.make(undefined), settingsChanges).pipe(
    Stream.buffer({ capacity: 1, strategy: "sliding" }),
    Stream.runForEach(() => announce().pipe(Effect.ignore({ log: true }))),
    Effect.forkScoped,
  );

  return AiConnections.of({
    state,
    test,
    models,
    save,
    remove,
    signIn,
    complete,
    open,
    privateTarget,
    servers,
    isNewer,
    changes,
  });
});

/** Needs a resolver for keys that are kept in a vault. */
export const layerWithoutSecrets = Layer.effect(AiConnections, make);
export const layer = layerWithoutSecrets.pipe(Layer.provide(SecretResolverLayer.layer));
