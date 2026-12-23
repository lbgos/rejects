import {
  type AiSignInAnswer,
  CodexSettings,
  type ProviderInstanceConfig,
} from "@t3tools/contracts";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Exit from "effect/Exit";
import * as ServerConfig from "../config.ts";
import { withCodexAppServerClient } from "../provider/CodexProvider.ts";
import {
  mergeClaudeProcessEnvironment,
  resolveClaudeHomePath,
} from "../provider/Drivers/ClaudeHome.ts";
import { resolveCodexHomeLayout } from "../provider/Drivers/CodexHomeLayout.ts";
import { AiError } from "./AiError.ts";
import { claudeConfigOf } from "./claudeKeys.ts";

const failed = () => new AiError({ code: "sign_in_failed" });

const PRINTABLE = /^[\x20-\x7e]{1,300}$/;
const quote = (word: string) =>
  /^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;

const claudeTool = Effect.fn("signIn.claudeTool")(function* (instance: ProviderInstanceConfig) {
  const config = claudeConfigOf(instance);
  const home = yield* HostProcess.HomeDirectory;
  const environment = yield* mergeClaudeProcessEnvironment(
    config,
    instance.environment,
    yield* HostProcess.Environment,
  );
  const wanted = expandHomePath(config.binaryPath || "claude", home);
  const binary = yield* resolveCommandPath(wanted, { env: environment }).pipe(
    Effect.map((found) => found ?? wanted),
  );
  return { binary, environment, folder: yield* resolveClaudeHomePath(config, environment) };
});

/** The line that signs Claude Code in as the engine's own user, in the folder the engine reads. */
export const claudeCommand = Effect.fn("signIn.claudeCommand")(function* (
  instance: ProviderInstanceConfig,
) {
  const { binary, folder } = yield* claudeTool(instance);
  const path = yield* Path.Path;
  const user = yield* HostProcess.Username;
  if (user === null) return yield* failed();
  const usual = path.join(yield* HostProcess.HomeDirectory, ".claude");
  const command = [
    "sudo",
    "-H",
    "-u",
    user,
    ...(folder === usual ? [] : ["env", `CLAUDE_CONFIG_DIR=${folder}`]),
    binary,
    "auth",
    "login",
  ]
    .map(quote)
    .join(" ");
  if (user.length > 32 || !PRINTABLE.test(command)) return yield* failed();
  return { command, runAs: user };
});

/**
 * When Claude Code last wrote its sign-in; undefined where it keeps that in a keychain. Only the
 * time is read, never the file.
 */
export const claudeSignInTime = Effect.fn("signIn.claudeSignInTime")(function* (
  instance: ProviderInstanceConfig,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { folder } = yield* claudeTool(instance);
  return yield* fs.stat(path.join(folder, ".credentials.json")).pipe(
    Effect.map(({ mtime }) => Option.getOrUndefined(mtime)?.getTime()),
    Effect.orElseSucceed(() => undefined),
  );
});

export const claudeSignOut = Effect.fn("signIn.claudeSignOut")(function* (
  instance: ProviderInstanceConfig,
) {
  const { binary, environment, folder } = yield* claudeTool(instance);
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  yield* spawner
    .exitCode(
      ChildProcess.make(binary, ["auth", "logout"], {
        env: { ...environment, CLAUDE_CONFIG_DIR: folder },
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      }),
    )
    .pipe(Effect.timeout("15 seconds"), Effect.ignore);
});

const decodeCodexSettings = Schema.decodeUnknownOption(CodexSettings);

const codexClient = Effect.fn("signIn.codexClient")(function* (instance: ProviderInstanceConfig) {
  const config = Option.getOrUndefined(decodeCodexSettings(instance.config ?? {}));
  // rejects keeps that sign-in itself, and Codex would not see one made here.
  if (config === undefined || config.setupMode === "managed") return yield* failed();
  const environment = yield* mergeProviderInstanceEnvironment(
    instance.environment,
    yield* HostProcess.Environment,
  );
  const layout = yield* resolveCodexHomeLayout({
    ...config,
    homePath: config.homePath.trim() || (environment.CODEX_HOME ?? ""),
  });
  const { client } = yield* withCodexAppServerClient({
    binaryPath: expandHomePath(config.binaryPath || "codex", yield* HostProcess.HomeDirectory),
    homePath: layout.effectiveHomePath,
    cwd: (yield* ServerConfig.ServerConfig).stateDir,
    environment,
  });
  return client;
});

/** Codex does not say how long its code lives; OpenAI's page says 15 minutes. */
const CODE_LIVES_MINUTES = 15;

export interface CodexSignIn {
  readonly shown: AiSignInAnswer;
  readonly expiresAt: DateTime.Utc;
  /** Whether Codex reported the sign-in as done; undefined while it waits. */
  readonly outcome: Effect.Effect<boolean | undefined>;
  readonly close: Effect.Effect<void>;
}

/** Codex's own device sign-in. Codex runs until the person is done and keeps what it gets. */
export const startCodexSignIn = Effect.fn("signIn.startCodexSignIn")(function* (
  instance: ProviderInstanceConfig,
  parent: Scope.Scope,
) {
  const scope = yield* Scope.fork(parent);
  const close = Scope.close(scope, Exit.void);
  return yield* Effect.gen(function* () {
    const client = yield* codexClient(instance);
    const done = yield* Deferred.make<boolean>();
    yield* client.handleServerNotification("account/login/completed", ({ success }) =>
      Deferred.succeed(done, success).pipe(Effect.asVoid),
    );
    yield* client.awaitTermination.pipe(
      Effect.catch(() => Deferred.succeed(done, false)),
      Effect.forkScoped,
    );
    const started = yield* client.request("account/login/start", { type: "chatgptDeviceCode" });
    if (started.type !== "chatgptDeviceCode") return yield* failed();
    const expiresAt = DateTime.add(yield* DateTime.now, { minutes: CODE_LIVES_MINUTES });
    return {
      shown: {
        phase: "waiting",
        url: started.verificationUrl,
        code: started.userCode,
        expiresAt: DateTime.formatIso(expiresAt),
      },
      expiresAt,
      outcome: Effect.map(Deferred.poll(done), (result) => Option.isSome(result)).pipe(
        Effect.flatMap((isDone) => (isDone ? Deferred.await(done) : Effect.undefined)),
      ),
      close,
    } satisfies CodexSignIn;
  }).pipe(
    Effect.timeout("20 seconds"),
    Effect.provideService(Scope.Scope, scope),
    Effect.tapError(() => close),
  );
}, Effect.mapError(failed));

export const codexSignOut = Effect.fn("signIn.codexSignOut")(
  function* (instance: ProviderInstanceConfig) {
    const client = yield* codexClient(instance);
    yield* client.request("account/logout", undefined);
  },
  Effect.scoped,
  Effect.timeout("20 seconds"),
  Effect.mapError(failed),
);
