// @effect-diagnostics nodeBuiltinImport:off - isIP is a pure check of the engine's address.
import * as NodeNet from "node:net";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import type { ProjectId } from "@t3tools/contracts";
import { runSshCommand } from "@t3tools/ssh/command";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isPrivateNetworkHost } from "@t3tools/shared/hostClassification";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { quoteRemoteArg } from "../device/sshDeviceScript.ts";
import { CallPolicy } from "../policy/CallPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import { makeRamFile } from "./ramFile.ts";
import { acceptsConnections, WYOMING_RATE, wyomingReady, wyomingTranscribe } from "./wyoming.ts";

export const CLOUD_VOICE_KEY = "voice-cloud-key";
const CLOUD_URL = "https://api.openai.com/v1/audio/transcriptions";
const CLOUD_MODEL = "gpt-4o-mini-transcribe";
const MAX_VOICE_SECONDS = 30 * 60;
const ENGINE_CONNECT_MS = 1_000;
const ENGINE_URL_RULE =
  "engine.url takes a loopback or private IP address, or localhost; other names are not looked up. Use the engine's IP address.";

/** A name can resolve anywhere, so only an address written out is known to be local. */
const isEngineUrl = (value: string) => {
  const url = URL.parse(value);
  if (url === null || !/^https?:$/.test(url.protocol)) return false;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  return host === "localhost" || (NodeNet.isIP(host) !== 0 && isPrivateNetworkHost(host));
};

/** Nemotron listens on the STT host's loopback, so it is reached through SSH; `identityFile` is a path on this server, never key material. `cloud` only overrides the fallback's endpoint. */
export const VoiceSettings = Schema.Struct({
  /** An OpenAI-style transcription endpoint (the full URL) on the local network, tried before the others. Audio goes there with no opt-in, so only a local address is taken. */
  engine: Schema.optional(
    Schema.Struct({
      url: Schema.String.check(Schema.makeFilter((value) => isEngineUrl(value) || ENGINE_URL_RULE)),
      model: Schema.String.check(Schema.isMinLength(1)),
    }),
  ),
  nemotron: Schema.optional(
    Schema.Struct({
      host: Schema.String.check(Schema.isMinLength(1)),
      user: Schema.String.check(Schema.isMinLength(1)),
      identityFile: Schema.String.check(Schema.isMinLength(1)),
      port: Schema.optional(Schema.Int),
      url: Schema.String.check(Schema.isPattern(/^https?:\/\/[^\s'"]+$/)),
    }),
  ),
  /** A Wyoming server on the local network for when Nemotron is off or down; local, so no opt-in. */
  whisper: Schema.optional(
    Schema.Struct({
      host: Schema.String.check(Schema.isMinLength(1)),
      port: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(65535)),
    }),
  ),
  cloud: Schema.optional(
    Schema.Struct({ url: Schema.optional(Schema.String), model: Schema.optional(Schema.String) }),
  ),
});
export type VoiceSettings = typeof VoiceSettings.Type;

export class SpeechError extends Schema.TaggedError<SpeechError>()("SpeechError", {
  reason: Schema.Literals([
    "off",
    "unavailable",
    "busy",
    "timeout",
    "rejected",
    "too-long",
    "empty",
  ]),
  detail: Schema.String,
  httpStatus: Schema.optional(Schema.Int),
}) {
  override get message() {
    return this.detail;
  }
}

/** The backend failed, not the recording: another backend, or a later try, may still transcribe it. */
export const isDown = (error: SpeechError) =>
  error.reason === "unavailable" || error.reason === "busy" || error.reason === "timeout";

export type LocalBackend = "nemotron" | "whisper";

export interface SpeechInput {
  readonly audio: Uint8Array;
  readonly mimeType: string;
  readonly fileName: string;
  /** The cloud may follow the local backends when they are down. */
  readonly cloud: boolean;
  /** Only this local backend, with no other tried. */
  readonly backend?: LocalBackend | undefined;
  /** Its Shared dictionary override applies; without it the environment's does. */
  readonly projectId?: ProjectId | undefined;
}

export class SpeechToText extends Context.Service<
  SpeechToText,
  {
    readonly transcribe: (
      input: SpeechInput,
    ) => Effect.Effect<
      { readonly text: string; readonly backend: "engine" | "nemotron" | "whisper" | "cloud" },
      SpeechError
    >;
    readonly ready: (backend?: LocalBackend) => Effect.Effect<boolean>;
    readonly configured: (backend: LocalBackend | "engine") => Effect.Effect<boolean>;
    /** The host that receives cloud audio. */
    readonly cloudHost: Effect.Effect<string>;
  }
>()("t3/voice/SpeechToText") {}

/**
 * Nemotron takes WAV only, so ffmpeg converts Telegram's OGG Opus to 16 kHz mono first.
 * No language goes with the request: detection matched hinted accuracy, and a wrong hint hurts mixed chats.
 */
const NEMOTRON_SCRIPT = `set -u
tmp=$(mktemp) && wav=$(mktemp) || exit 1
trap 'rm -f "$tmp" "$wav"' EXIT
base64 -d >"$tmp" || exit 1
if ! ffmpeg -nostdin -loglevel error -y -i "$tmp" -ac 1 -ar 16000 -c:a pcm_s16le -f wav "$wav"; then
  echo '{"error":{"type":"invalid_request_error","message":"unreadable audio"}}'
  exit 0
fi
curl -sS --connect-timeout 2 --max-time "$2" -F model=nemotron-transcribe -F response_format=json \\
  -F "file=@$wav;type=audio/wav" "$1/v1/audio/transcriptions"`;

const Reply = Schema.Struct({
  text: Schema.optional(Schema.String),
  error: Schema.optional(
    Schema.Struct({
      type: Schema.optional(Schema.String),
      message: Schema.optional(Schema.String),
    }),
  ),
});
const decodeReply = Schema.decodeUnknownOption(Schema.fromJsonString(Reply));
const decodeSettings = Schema.decodeUnknownEffect(Schema.fromJsonString(VoiceSettings));

export const readReply = (
  body: string,
  backend: string,
): { readonly text: string } | SpeechError => {
  const reply = decodeReply(body.trim());
  if (Option.isNone(reply))
    return new SpeechError({ reason: "unavailable", detail: `${backend} sent no transcript.` });
  if (reply.value.error)
    return new SpeechError({
      reason: reply.value.error.type === "invalid_request_error" ? "rejected" : "unavailable",
      detail: `${backend}: ${reply.value.error.message ?? "transcription failed"}`,
    });
  const text = reply.value.text?.trim() ?? "";
  return text
    ? { text }
    : new SpeechError({ reason: "empty", detail: "No speech was recognized." });
};

const cloudHost = (endpoint: VoiceSettings["cloud"]) =>
  URL.parse(endpoint?.url ?? CLOUD_URL)?.host || "an invalid address";

/** The status alone decides: APIs answer a bad key and a bad file with the same error type, and their text stays out of logs. */
const cloudFailure = (host: string, status: number) => {
  const rejected = [400, 413, 415, 422].includes(status);
  const what =
    status === 401 || status === 403
      ? "refused the speech key"
      : status === 402
        ? "has no credit left"
        : status === 429
          ? "is over its rate limit or quota"
          : rejected
            ? "did not accept the recording"
            : "could not transcribe right now";
  return new SpeechError({
    reason: rejected ? "rejected" : "unavailable",
    detail: `${host} ${what} (HTTP ${status}).`,
    httpStatus: status,
  });
};

const engineFailure = (name: string, status: number) => {
  const [reason, what] =
    status === 503
      ? (["busy", "is busy"] as const)
      : status === 413
        ? (["too-long", "does not take a recording this long"] as const)
        : status === 400
          ? (["rejected", "could not read the recording"] as const)
          : (["unavailable", "failed"] as const);
  return new SpeechError({
    reason,
    detail: `${name} ${what} (HTTP ${status}).`,
    httpStatus: status,
  });
};

const identityArgs = (target: NonNullable<VoiceSettings["nemotron"]>) => [
  "-i",
  target.identityFile,
  "-o",
  "IdentitiesOnly=yes",
  "-o",
  "StrictHostKeyChecking=accept-new",
  "-o",
  "ConnectTimeout=5",
];

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const http = yield* HttpClient.HttpClient;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  // The engine is on the local network: its own agent reads no proxy from the environment, and node:http follows no redirect.
  const direct = yield* NodeHttpClient.makeNodeHttp.pipe(
    Effect.provideServiceEffect(NodeHttpClient.HttpAgent, NodeHttpClient.makeAgent()),
  );
  const file = path.join(config.stateDir, "voice.json");
  const settings = fs.readFileString(file).pipe(
    Effect.flatMap(decodeSettings),
    Effect.catch((cause) =>
      cause._tag === "PlatformError" && cause.reason._tag === "NotFound"
        ? Effect.succeed<VoiceSettings>({})
        : Effect.logWarning(
            // Only the rule is repeated: the rest of the cause quotes the file.
            String(cause).includes(ENGINE_URL_RULE)
              ? `voice.json on the server is invalid; speech is off. ${ENGINE_URL_RULE}`
              : "voice.json on the server is invalid; speech is off.",
          ).pipe(Effect.as<VoiceSettings>({})),
    ),
  );
  const unavailable = (detail: string) => new SpeechError({ reason: "unavailable", detail });
  const deadlineSeconds = (input: SpeechInput) =>
    Math.min(300, Math.ceil(20 + input.audio.length / 1500));

  const nemotron = Effect.fn("SpeechToText.nemotron")(function* (
    target: NonNullable<VoiceSettings["nemotron"]>,
    input: SpeechInput,
  ) {
    const seconds = deadlineSeconds(input);
    const { stdout } = yield* runSshCommand(
      {
        alias: target.host,
        hostname: target.host,
        username: target.user,
        port: target.port ?? null,
      },
      {
        batchMode: "yes",
        preHostArgs: identityArgs(target),
        remoteCommandArgs: [
          "sh",
          "-c",
          quoteRemoteArg(NEMOTRON_SCRIPT),
          "stt",
          quoteRemoteArg(target.url),
          String(seconds),
        ],
        stdin: Buffer.from(input.audio).toString("base64"),
        timeoutMs: (seconds + 15) * 1000,
      },
    ).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.mapError(() => unavailable("Nemotron did not answer.")),
    );
    const reply = readReply(stdout, "Nemotron");
    return "text" in reply ? reply.text : yield* reply;
  });

  /** Only Linux has the RAM file; elsewhere ffmpeg reads a private temporary file. */
  const stage = Effect.fn("SpeechToText.stage")(function* (audio: Uint8Array) {
    if ((yield* HostProcess.Platform) === "linux")
      return yield* makeRamFile(audio).pipe(
        Effect.mapError(() => unavailable("This server has no memory-backed /dev/shm for audio.")),
      );
    return yield* fs.makeTempFileScoped({ prefix: "t3-voice-" }).pipe(
      Effect.tap((file) => fs.chmod(file, 0o600)),
      Effect.tap((file) => fs.writeFile(file, audio)),
      Effect.mapError(() => unavailable("The audio could not be staged for ffmpeg.")),
    );
  });

  /** It reads a seekable file: an MP4 may keep its index at the end, which a pipe cannot reach. Decoding stops past the cap, which bounds memory: 30 minutes of PCM is about 58 MB. */
  const toPcm = Effect.fn("SpeechToText.toPcm")(function* (audio: Uint8Array) {
    const input = yield* stage(audio);
    const ffmpeg = ChildProcess.make(
      "ffmpeg",
      [
        "-nostdin",
        "-loglevel",
        "error",
        "-i",
        input,
        "-ac",
        "1",
        "-ar",
        String(WYOMING_RATE),
        "-t",
        String(MAX_VOICE_SECONDS + 1),
        "-f",
        "s16le",
        "pipe:1",
      ],
      { stdin: "ignore", killSignal: "SIGKILL" },
    );
    const child = yield* spawner
      .spawn(ffmpeg)
      .pipe(Effect.mapError(() => unavailable("ffmpeg is missing on this server.")));
    const [chunks, code] = yield* Effect.all(
      [Stream.runCollect(child.stdout), child.exitCode, Stream.runDrain(child.stderr)],
      { concurrency: "unbounded" },
    ).pipe(
      Effect.timeout("2 minutes"),
      Effect.mapError(() => unavailable("ffmpeg did not finish.")),
    );
    if (Number(code) !== 0)
      return yield* new SpeechError({ reason: "rejected", detail: "The audio could not be read." });
    const pcm = Buffer.concat(chunks);
    if (pcm.length > MAX_VOICE_SECONDS * WYOMING_RATE * 2)
      return yield* new SpeechError({
        reason: "too-long",
        detail: `Voice notes over ${MAX_VOICE_SECONDS / 60} minutes are not transcribed.`,
      });
    return pcm;
  }, Effect.scoped);

  const whisper = Effect.fn("SpeechToText.whisper")(function* (
    target: NonNullable<VoiceSettings["whisper"]>,
    input: SpeechInput,
  ) {
    const pcm = yield* toPcm(input.audio);
    const text = yield* wyomingTranscribe(target, pcm, deadlineSeconds(input) * 1000).pipe(
      Effect.mapError((error) => unavailable(`Whisper ${error.detail}.`)),
    );
    if (!text.trim())
      return yield* new SpeechError({ reason: "empty", detail: "No speech was recognized." });
    return text.trim();
  });

  const post = (
    client: HttpClient.HttpClient,
    host: string,
    request: HttpClientRequest.HttpClientRequest,
    deadlineMs: number,
  ) =>
    client.execute(request).pipe(
      Effect.flatMap((response) =>
        Effect.map(response.text, (body) => ({ status: response.status, body })),
      ),
      // A redirect would hand the audio to a host the settings do not name.
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      // A failed client span records the error, which holds the request and its body.
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.mapError(() => unavailable(`${host} did not answer.`)),
      Effect.timeoutOrElse({
        duration: deadlineMs,
        orElse: () =>
          Effect.fail(
            new SpeechError({ reason: "timeout", detail: `${host} took too long to answer.` }),
          ),
      }),
    );

  /** The Shared dictionary's terms, comma separated. */
  const dictionary = (projectId: ProjectId | undefined) =>
    serverSettings.getSettings.pipe(
      Effect.map((current) =>
        resolveProjectSettings(current, projectId ?? null)
          .settings.speechProjectCustomWords.map(({ term }) => term)
          .join(", "),
      ),
      Effect.catch(() => Effect.logWarning("voice.stt.dictionary-unreadable").pipe(Effect.as(""))),
    );

  const engine = Effect.fn("SpeechToText.engine")(function* (
    target: NonNullable<VoiceSettings["engine"]>,
    input: SpeechInput,
  ) {
    const name = "The speech engine";
    const url = new URL(target.url);
    const listens = yield* acceptsConnections(
      {
        host: url.hostname.replace(/^\[|\]$/g, ""),
        port: Number(url.port) || (url.protocol === "https:" ? 443 : 80),
      },
      ENGINE_CONNECT_MS,
    );
    if (!listens) return yield* unavailable(`${name} is off or unreachable.`);
    const form = new FormData();
    form.set("model", target.model);
    form.set("response_format", "json");
    form.set("file", new Blob([input.audio], { type: input.mimeType }), input.fileName);
    const prompt = yield* dictionary(input.projectId);
    if (prompt) form.set("prompt", prompt);
    // Encoded here: node:http would send form data chunked, with no content length.
    const multipart = new Response(form);
    const payload = yield* Effect.promise(() => multipart.arrayBuffer());
    const { status, body } = yield* post(
      direct,
      name,
      HttpClientRequest.post(target.url).pipe(
        HttpClientRequest.bodyUint8Array(
          new Uint8Array(payload),
          multipart.headers.get("content-type") ?? undefined,
        ),
      ),
      deadlineSeconds(input) * 1000,
    );
    if (status < 200 || status >= 300) return yield* engineFailure(name, status);
    const reply = readReply(body, name);
    return "text" in reply ? reply.text : yield* reply;
  });

  const cloud = Effect.fn("SpeechToText.cloud")(function* (
    endpoint: VoiceSettings["cloud"],
    input: SpeechInput,
  ) {
    const host = cloudHost(endpoint);
    const key = yield* secrets.get(CLOUD_VOICE_KEY).pipe(Effect.option, Effect.map(Option.flatten));
    if (Option.isNone(key)) return yield* unavailable("The cloud speech key is not set.");
    const form = new FormData();
    form.set("model", endpoint?.model ?? CLOUD_MODEL);
    form.set("file", new Blob([input.audio], { type: input.mimeType }), input.fileName);
    const { status, body } = yield* post(
      http,
      host,
      HttpClientRequest.post(endpoint?.url ?? CLOUD_URL).pipe(
        HttpClientRequest.bearerToken(new TextDecoder().decode(key.value).trim()),
        HttpClientRequest.bodyFormData(form),
      ),
      120_000,
    );
    if (status < 200 || status >= 300) return yield* cloudFailure(host, status);
    const reply = readReply(body, host);
    return "text" in reply ? reply.text : yield* reply;
  });

  const nemotronReady = (target: NonNullable<VoiceSettings["nemotron"]>) => {
    const script = 'curl -fsS --max-time 2 "$1"';
    return runSshCommand(
      {
        alias: target.host,
        hostname: target.host,
        username: target.user,
        port: target.port ?? null,
      },
      {
        batchMode: "yes",
        preHostArgs: identityArgs(target),
        remoteCommandArgs: [
          "sh",
          "-c",
          quoteRemoteArg(script),
          "ready",
          quoteRemoteArg(`${target.url}/ready`),
        ],
        stdin: "",
        timeoutMs: 4_000,
      },
    ).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.map(({ stdout }) => /"ready"\s*:\s*true/u.test(stdout)),
      Effect.orElseSucceed(() => false),
    );
  };
  const whisperReady = (target: NonNullable<VoiceSettings["whisper"]>) =>
    wyomingReady(target, 2_000).pipe(Effect.orElseSucceed(() => false));

  return SpeechToText.of({
    configured: Effect.fn("SpeechToText.configured")(function* (backend) {
      return (yield* settings)[backend] !== undefined;
    }),
    cloudHost: settings.pipe(Effect.map(({ cloud }) => cloudHost(cloud))),
    ready: Effect.fn("SpeechToText.ready")(function* (backend) {
      const current = yield* settings;
      if (backend !== "whisper" && current.nemotron && (yield* nemotronReady(current.nemotron)))
        return true;
      if (backend !== "nemotron" && current.whisper && (yield* whisperReady(current.whisper)))
        return true;
      return false;
    }),
    transcribe: Effect.fn("SpeechToText.transcribe")(function* (input) {
      const current = yield* settings;
      let failure = new SpeechError({
        reason: "off",
        detail: "Speech recognition is not set up on this server.",
      });
      let refusal = "";
      const wants = (backend: LocalBackend) => (input.backend ?? backend) === backend;
      const any = input.backend === undefined;
      const attempts = [
        ["engine", any && current.engine && engine(current.engine, input)],
        ["nemotron", wants("nemotron") && current.nemotron && nemotron(current.nemotron, input)],
        ["whisper", wants("whisper") && current.whisper && whisper(current.whisper, input)],
        ["cloud", any && input.cloud && cloud(current.cloud, input)],
      ] as const;
      for (const [backend, attempt] of attempts) {
        if (!attempt) continue;
        if (backend === "cloud") {
          const refused = yield* (yield* CallPolicy).outside("cloud-speech");
          if (Option.isSome(refused)) {
            refusal = refused.value;
            continue;
          }
        }
        const result = yield* attempt.pipe(Effect.result);
        if (result._tag === "Success") return { text: result.success, backend };
        const { reason, detail, httpStatus } = result.failure;
        yield* Effect.logWarning("voice.stt.failed", {
          backend,
          reason,
          httpStatus,
          bytes: input.audio.length,
        });
        // The engine takes smaller files than Whisper, so its refusal is not final; silence is.
        if (!isDown(result.failure) && (backend !== "engine" || reason === "empty"))
          return yield* result.failure;
        // With an engine of its own the server says why that failed, not only the last fallback.
        failure =
          current.engine && failure.reason !== "off"
            ? new SpeechError({ reason: failure.reason, detail: `${failure.detail} ${detail}` })
            : result.failure;
      }
      return yield* refusal
        ? new SpeechError({ reason: failure.reason, detail: `${failure.detail} ${refusal}` })
        : failure;
    }),
  });
});

export const layer = Layer.effect(SpeechToText, make);
