import type { ProviderInstanceConfig, ServerSettings } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { SECRET_REDACTED } from "../settingsSecrets.ts";
import { serverOf } from "./address.ts";
import {
  CLAUDE_KEY_VARIABLES,
  claudeConfigOf,
  claudeRoute,
  claudeServerOf,
  NO_KEY,
} from "./claudeKeys.ts";
import { KeyServers } from "./KeyServers.ts";

interface KeySlot {
  readonly id: string;
  readonly server: string | undefined;
  /** Undefined for a key that is saved already, or kept in a secret provider. */
  readonly key: string | undefined;
}

const RemoteServer = Schema.Struct({ serverUrl: Schema.String, serverPassword: Schema.Unknown });
export const isRemoteServer = Schema.is(RemoteServer);

const typed = (value: unknown) =>
  typeof value === "string" && value.trim() && ![SECRET_REDACTED, NO_KEY].includes(value.trim())
    ? value.trim()
    : undefined;

const claudeSlots = Effect.fnUntraced(function* (
  instance: string,
  { environment = [], config }: ProviderInstanceConfig,
) {
  const readable: Record<string, string | undefined> = { ...(yield* HostProcess.Environment) };
  for (const { name, value, valueRedacted } of environment)
    readable[name] = typeof value === "string" && valueRedacted !== true ? value : undefined;
  const { baseUrl } = yield* claudeRoute(claudeConfigOf({ config }), readable);
  const isHidden =
    baseUrl === undefined && environment.some(({ name }) => name === "ANTHROPIC_BASE_URL");
  const server = isHidden ? undefined : claudeServerOf(baseUrl);
  return environment.flatMap(({ name, value, valueRedacted }): ReadonlyArray<KeySlot> =>
    CLAUDE_KEY_VARIABLES.some((variable) => variable === name)
      ? [
          {
            id: `${instance}/${name}`,
            server,
            key: valueRedacted === true ? undefined : typed(value),
          },
        ]
      : [],
  );
});

const keySlots = Effect.fnUntraced(function* (settings: ServerSettings) {
  const slots: Array<KeySlot> = [];
  for (const [id, instance] of Object.entries(settings.providerInstances)) {
    const { config } = instance;
    if (instance.driver === "claudeAgent") slots.push(...(yield* claudeSlots(id, instance)));
    if (isRemoteServer(config))
      slots.push({
        id: `${id}/serverPassword`,
        server: serverOf(config.serverUrl),
        key: typed(config.serverPassword),
      });
  }
  for (const [id, { baseUrl, apiKey }] of Object.entries(settings.textGenerators))
    slots.push({ id: `text/${id}`, server: serverOf(baseUrl), key: typed(apiKey) });
  return slots;
});

/**
 * Ties each key that a save brings to the address it is saved with. It runs before the key is
 * stored: a crash in between must not leave a new key next to the old address with no owner.
 */
export const tieEnteredKeys = Effect.fn("enteredKeys.tieEnteredKeys")(function* (
  current: ServerSettings,
  next: ServerSettings,
) {
  const keys = yield* KeyServers;
  const before = new Map((yield* keySlots(current)).map((slot) => [slot.id, slot]));
  const slots = yield* keySlots(next);
  for (const { id, key, server } of slots) {
    const previous = before.get(id);
    // A client sends a variable that is not marked as secret back with every save.
    if (key === undefined || server === undefined || key === previous?.key) continue;
    const left =
      previous?.server !== undefined && !slots.some((slot) => slot.server === previous.server)
        ? previous.server
        : undefined;
    yield* keys.tie(key, server, left);
  }
});

/** A server's config without its password, when that password belongs to another address. */
export const withOwnPassword = Effect.fn("enteredKeys.withOwnPassword")(function* <Config>(
  config: Config,
) {
  // Without an address the server runs on this machine, and the password goes nowhere.
  if (!isRemoteServer(config) || !config.serverUrl.trim()) return config;
  const password = typed(config.serverPassword);
  const server = serverOf(config.serverUrl);
  if (password === undefined || (yield* (yield* KeyServers).allows(password, server)))
    return config;
  return { ...config, serverPassword: "" };
});
