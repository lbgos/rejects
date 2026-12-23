import * as Effect from "effect/Effect";
import { serverOf } from "./address.ts";
import { KeyServers } from "./KeyServers.ts";

export const ANTHROPIC_ADDRESS = "https://api.anthropic.com";

/** What Claude Code sends to `ANTHROPIC_BASE_URL`. */
export const CLAUDE_KEY_VARIABLES = [
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_CUSTOM_HEADERS",
  "CLAUDE_CODE_OAUTH_TOKEN",
] as const;

/** `environment` without the keys that belong to another server than `baseUrl`. */
export const withKeysOf = Effect.fn("claudeKeys.withKeysOf")(function* <
  Environment extends Readonly<Record<string, unknown>>,
>(baseUrl: unknown, environment: Environment) {
  const keys = yield* KeyServers;
  const address = typeof baseUrl === "string" && baseUrl.trim() ? baseUrl : ANTHROPIC_ADDRESS;
  const server = serverOf(address);
  if (server === undefined) return environment;
  const kept: Record<string, unknown> = { ...environment };
  for (const name of CLAUDE_KEY_VARIABLES) {
    const value = environment[name];
    if (typeof value !== "string" || !value.trim()) continue;
    if (yield* keys.allows(value.trim(), server)) continue;
    delete kept[name];
    yield* Effect.logWarning(
      "An API key was entered for another address, so it is not sent. Enter it again for this one.",
      { variable: name, server },
    );
  }
  return kept as Environment;
});
