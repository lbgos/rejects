import { ClaudeSettings, type ProviderInstanceConfig } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { readClaudeSettingsEnv } from "../provider/Drivers/ClaudeSkills.ts";
import { serverOf } from "./address.ts";
import { KeyServers } from "./KeyServers.ts";

export const ANTHROPIC_ADDRESS = "https://api.anthropic.com";

/** Claude Code wants a key even for a server that needs none. */
export const NO_KEY = "none";

/** What Claude Code sends to `ANTHROPIC_BASE_URL`. */
export const CLAUDE_KEY_VARIABLES = [
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_CUSTOM_HEADERS",
  "CLAUDE_CODE_OAUTH_TOKEN",
] as const;

type Environment = Readonly<Record<string, string | undefined>>;

const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);
export const claudeConfigOf = (instance: Pick<ProviderInstanceConfig, "config">) =>
  Option.getOrElse(decodeClaudeSettings(instance.config ?? {}), () => ({
    homePath: "",
    binaryPath: "claude",
    customModels: [],
  }));

/** The server Claude Code talks to with this `ANTHROPIC_BASE_URL`. */
export const claudeServerOf = (baseUrl: unknown) =>
  serverOf(typeof baseUrl === "string" && baseUrl.trim() ? baseUrl : ANTHROPIC_ADDRESS);

/**
 * The address and the keys Claude Code ends up with: its own settings files win over the
 * environment of its process. Whatever needs to know either has to ask here.
 */
export const claudeRoute = Effect.fn("claudeKeys.claudeRoute")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  environment: Environment,
) {
  const own = yield* readClaudeSettingsEnv(config, undefined, environment);
  const effective: Record<string, string | undefined> = { ...environment };
  for (const [name, value] of Object.entries(own))
    if (typeof value === "string") effective[name] = value;
  return { own, effective, baseUrl: effective.ANTHROPIC_BASE_URL };
});

/** `environment` without the keys that belong to another server than `baseUrl`. */
export const withKeysOf = Effect.fn("claudeKeys.withKeysOf")(function* <
  Variables extends Readonly<Record<string, unknown>>,
>(baseUrl: unknown, environment: Variables) {
  const keys = yield* KeyServers;
  const server = claudeServerOf(baseUrl);
  const kept: Record<string, unknown> = { ...environment };
  for (const name of CLAUDE_KEY_VARIABLES) {
    const value = environment[name];
    if (typeof value !== "string" || !value.trim() || value.trim() === NO_KEY) continue;
    if (!(yield* keys.allows(value.trim(), server))) delete kept[name];
  }
  return kept as Variables;
});

export class ClaudeKeyHeldBackError extends Schema.TaggedError<ClaudeKeyHeldBackError>()(
  "ClaudeKeyHeldBackError",
  {},
) {
  override get message(): string {
    return "Claude Code was not started. The address in its settings.json changed, and the key was entered for another one. Enter the key again in the AI connections.";
  }
}

/**
 * Fails while Claude Code would send a key to a server it was not entered for. Nobody else can
 * hold back a key in Claude's own settings.json, and that file can change while the server runs,
 * so this belongs right before each start.
 */
export const makeClaudeKeyCheck = Effect.fn("claudeKeys.makeClaudeKeyCheck")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  environment: Environment,
) {
  const keys = yield* KeyServers;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return Effect.gen(function* () {
    const { baseUrl, effective } = yield* claudeRoute(config, environment);
    const kept = yield* withKeysOf(baseUrl, effective);
    if (CLAUDE_KEY_VARIABLES.some((name) => kept[name] !== effective[name]))
      return yield* new ClaudeKeyHeldBackError();
  }).pipe(
    Effect.provideService(KeyServers, keys),
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
  );
});
