import {
  type AiConnectionKind,
  type AiService,
  isSecretReference,
  type ProviderInstanceConfig,
  resolveProviderInstanceEnabled,
  type SecretReference,
  type ServerSettings,
  type SettingsSecretValue,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import { claudeUpstream } from "../bots/BotModelProxy.ts";
import { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import { type AiAddress, parseAddress, serverOf } from "./address.ts";
import {
  ANTHROPIC_ADDRESS,
  CLAUDE_KEY_VARIABLES,
  claudeConfigOf,
  claudeRoute,
  NO_KEY,
  withKeysOf,
} from "./claudeKeys.ts";
import { isRemoteServer } from "./enteredKeys.ts";
import { KeyServers } from "./KeyServers.ts";

export const SERVICE_ADDRESS: Readonly<Record<Exclude<AiService, "custom">, string>> = {
  anthropic: ANTHROPIC_ADDRESS,
  openai: "https://api.openai.com",
  openrouter: "https://openrouter.ai/api",
};
const serviceAt = (server: string | undefined): AiService => {
  for (const service of ["anthropic", "openai", "openrouter"] as const)
    if (server === serverOf(SERVICE_ADDRESS[service])) return service;
  return "custom";
};

/** A provider instance or text generator, read as a connection. */
export interface AiSource {
  readonly id: string;
  readonly name: string | undefined;
  /** What runs it. `other` is a tool with a configuration of its own, such as OpenCode. */
  readonly backing: "claude" | "codex" | "generator" | "other";
  readonly kind: AiConnectionKind;
  readonly service?: AiService;
  readonly address?: AiAddress;
  /** The other server a tool with its own configuration connects to. */
  readonly remote?: string;
  readonly api: { readonly kind: "anthropic" | "openai"; readonly prefix: string };
  /** The key as headers; empty when there is none, or when it belongs to another server. */
  readonly headers: Readonly<Record<string, string>>;
  readonly key: string | undefined;
  /** There is one in a vault, and this reading left it there. */
  readonly keyUnread: boolean;
  readonly keyAllowed: boolean;
  readonly serverConfig: boolean;
  /** Written in the settings and turned on, so somebody set it up. */
  readonly configured: boolean;
}

type ReadSecret = (reference: SecretReference) => Effect.Effect<string | undefined>;

/** The server behind a connection; undefined for a plan and for a tool that runs here. */
export const serverBehind = ({ address, remote }: AiSource) => address?.server ?? remote;

const literal = (value: SettingsSecretValue, read: ReadSecret) =>
  isSecretReference(value) ? read(value) : Effect.succeed(value);

const withoutVersion = (address: string) => address.replace(/\/v1\/*$/, "");

const claudeSource = Effect.fn("sources.claudeSource")(function* (
  id: string,
  instance: ProviderInstanceConfig,
  configured: boolean,
  read: ReadSecret,
) {
  const host = yield* HostProcess.Environment;
  const own: Record<string, string> = {};
  const unread = new Set<string>();
  for (const { name, value } of instance.environment ?? []) {
    const plain = yield* literal(value, read);
    if (plain === undefined) unread.add(name);
    else own[name] = plain;
  }
  const environment = { ...host, ...own };
  const { effective: merged } = yield* claudeRoute(claudeConfigOf(instance), environment);
  const written = (name: string) => merged[name]?.trim() || undefined;
  const fromServer = (name: string) =>
    written(name) !== undefined && written(name) !== (own[name]?.trim() || undefined);
  const keyName = CLAUDE_KEY_VARIABLES.find((name) => written(name) !== undefined);
  const stored = keyName === undefined ? undefined : written(keyName);
  const key = stored === NO_KEY ? undefined : stored;
  const base = {
    id,
    name: instance.displayName,
    backing: "claude",
    api: { kind: "anthropic", prefix: "/v1" },
    configured,
  } as const;
  const baseUrl = written("ANTHROPIC_BASE_URL");
  const keyUnread =
    key === undefined &&
    CLAUDE_KEY_VARIABLES.some((name) => name !== "CLAUDE_CODE_OAUTH_TOKEN" && unread.has(name));
  const isPlan = !keyUnread && (keyName === undefined || keyName === "CLAUDE_CODE_OAUTH_TOKEN");
  if (isPlan && baseUrl === undefined)
    return {
      ...base,
      kind: "claude",
      headers: {},
      key: undefined,
      keyUnread: false,
      keyAllowed: true,
      serverConfig: false,
    } satisfies AiSource;
  const address = parseAddress(baseUrl ?? ANTHROPIC_ADDRESS);
  const service = serviceAt(address?.server);
  const allowed = yield* withKeysOf(baseUrl, merged);
  const keyAllowed = key === undefined || (keyName !== undefined && allowed[keyName] !== undefined);
  // A plan's token is Claude Code's to send, never ours.
  const upstream = isPlan ? undefined : yield* claudeUpstream(undefined, allowed);
  const isKeyless = key === undefined && !keyUnread && service === "custom";
  return {
    ...base,
    kind: isKeyless ? "server" : "key",
    ...(isKeyless ? {} : { service }),
    ...(address === undefined ? {} : { address }),
    headers: key === undefined ? {} : (upstream?.headers ?? {}),
    key,
    keyUnread,
    keyAllowed,
    serverConfig: fromServer("ANTHROPIC_BASE_URL") || CLAUDE_KEY_VARIABLES.some(fromServer),
  } satisfies AiSource;
});

/** Everything in the settings that could be a connection, turned off or not in use included. */
export const readSources = Effect.fn("sources.readSources")(function* (
  settings: ServerSettings,
  readFor: (id: string) => ReadSecret,
) {
  const keys = yield* KeyServers;
  const sources: Array<AiSource> = [];
  for (const [id, instance] of Object.entries(deriveProviderInstanceConfigMap(settings))) {
    const configured =
      Object.hasOwn(settings.providerInstances, id) && resolveProviderInstanceEnabled(instance);
    if (instance.driver === "claudeAgent") {
      sources.push(yield* claudeSource(id, instance, configured, readFor(id)));
      continue;
    }
    const isCodex = instance.driver === "codex";
    const remote = isRemoteServer(instance.config)
      ? serverOf(instance.config.serverUrl)
      : undefined;
    sources.push({
      id,
      name: instance.displayName ?? (isCodex ? "ChatGPT" : undefined),
      backing: isCodex ? "codex" : "other",
      kind: isCodex ? "chatgpt" : "key",
      ...(isCodex ? {} : { service: "custom" }),
      ...(remote === undefined ? {} : { remote }),
      api: { kind: "openai", prefix: "" },
      headers: {},
      key: undefined,
      keyUnread: false,
      keyAllowed: true,
      serverConfig: !isCodex,
      configured,
    });
  }
  for (const [id, generator] of Object.entries(settings.textGenerators)) {
    const key = (yield* literal(generator.apiKey, readFor(id)))?.trim() || undefined;
    const address = parseAddress(withoutVersion(generator.baseUrl));
    const service = serviceAt(address?.server);
    const keyUnread = key === undefined && isSecretReference(generator.apiKey);
    const isKeyless = key === undefined && !keyUnread && service === "custom";
    const keyAllowed = key === undefined || (yield* keys.allows(key, serverOf(generator.baseUrl)));
    sources.push({
      id,
      name: generator.label,
      backing: "generator",
      kind: isKeyless ? "server" : "key",
      ...(isKeyless ? {} : { service }),
      ...(address === undefined ? {} : { address }),
      api: {
        kind: generator.kind === "anthropic" ? "anthropic" : "openai",
        prefix: /\/v1\/*$/.test(generator.baseUrl) ? "/v1" : "",
      },
      headers:
        key === undefined || !keyAllowed ? {} : keyHeaders(generator.kind === "anthropic", key),
      key,
      keyUnread,
      keyAllowed,
      serverConfig: false,
      configured: generator.enabled,
    });
  }
  return sources;
});

/** Anthropic's own API takes its key in a header of its own. */
export const keyHeaders = (isAnthropic: boolean, key: string): Readonly<Record<string, string>> =>
  isAnthropic ? { "x-api-key": key } : { authorization: `Bearer ${key}` };
