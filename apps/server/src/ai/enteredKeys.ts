import type { ServerSettings } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { SECRET_REDACTED } from "../settingsSecrets.ts";
import { serverOf } from "./address.ts";
import { ANTHROPIC_ADDRESS, CLAUDE_KEY_VARIABLES } from "./claudeKeys.ts";
import { KeyServers } from "./KeyServers.ts";

interface KeySlot {
  readonly id: string;
  readonly server: string | undefined;
  /** Undefined for a key that is saved already, or kept in a secret provider. */
  readonly key: string | undefined;
}

const RemoteServer = Schema.Struct({ serverUrl: Schema.String, serverPassword: Schema.Unknown });
const isRemoteServer = Schema.is(RemoteServer);

const typed = (value: unknown) =>
  typeof value === "string" && value.trim() && value !== SECRET_REDACTED ? value.trim() : undefined;

const keySlots = (settings: ServerSettings): ReadonlyArray<KeySlot> => [
  ...Object.entries(settings.providerInstances).flatMap(([instance, { environment, config }]) => {
    const address = environment?.find(({ name }) => name === "ANTHROPIC_BASE_URL")?.value;
    const server = serverOf(typeof address === "string" && address ? address : ANTHROPIC_ADDRESS);
    return [
      ...CLAUDE_KEY_VARIABLES.flatMap((name) =>
        (environment ?? [])
          .filter((variable) => variable.name === name)
          .map((variable) => ({
            id: `${instance}/${name}`,
            server,
            key: variable.valueRedacted === true ? undefined : typed(variable.value),
          })),
      ),
      ...(isRemoteServer(config)
        ? [
            {
              id: `${instance}/serverPassword`,
              server: serverOf(config.serverUrl),
              key: typed(config.serverPassword),
            },
          ]
        : []),
    ];
  }),
  ...Object.entries(settings.textGenerators).map(([id, { baseUrl, apiKey }]) => ({
    id: `text/${id}`,
    server: serverOf(baseUrl),
    key: typed(apiKey),
  })),
];

/**
 * Ties each key that a save brings to the address it is saved with. It runs before the key is
 * stored: a crash in between must not leave a new key next to the old address with no owner.
 */
export const tieEnteredKeys = Effect.fn("enteredKeys.tieEnteredKeys")(function* (
  current: ServerSettings,
  next: ServerSettings,
) {
  const keys = yield* KeyServers;
  const before = new Map(keySlots(current).map((slot) => [slot.id, slot]));
  const slots = keySlots(next);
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
  if (!isRemoteServer(config)) return config;
  const password = typed(config.serverPassword);
  const server = serverOf(config.serverUrl);
  if (password === undefined || server === undefined) return config;
  if (yield* (yield* KeyServers).allows(password, server)) return config;
  yield* Effect.logWarning(
    "A server password was entered for another address, so it is not sent. Enter it again.",
    { server },
  );
  return { ...config, serverPassword: "" };
});
