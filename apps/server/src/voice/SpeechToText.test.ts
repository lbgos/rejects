// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalFetchInEffect:off - local servers stand in for Whisper and the engine, and dictation goes through its real route.
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientResponse,
  HttpRouter,
  HttpServer,
} from "effect/http";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as Undici from "undici";
import { ProjectId, VOICE_TRANSCRIBE } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { CallPolicy } from "../policy/CallPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VoiceHttp from "./http.ts";
import { readReply, SpeechError, SpeechToText, VoiceSettings, layer } from "./SpeechToText.ts";

it.each([
  { name: "a transcript", body: '{"text":" Привіт, як справи? "}', expected: "Привіт, як справи?" },
  {
    name: "audio the server refuses",
    body: '{"error":{"type":"invalid_request_error","message":"unreadable audio"}}',
    expected: "rejected",
  },
  {
    name: "a server error",
    body: '{"error":{"type":"server_error","message":"model not loaded"}}',
    expected: "unavailable",
  },
  { name: "a proxy error page", body: "<html>502 Bad Gateway</html>", expected: "unavailable" },
  { name: "silence", body: '{"text":"  "}', expected: "empty" },
])("reads $name", ({ body, expected }) => {
  const reply = readReply(body, "Nemotron");
  assert.strictEqual("text" in reply ? reply.text : reply.reason, expected);
});

const decodeVoiceSettings = Schema.decodeUnknownResult(VoiceSettings);
it.each([
  { url: "http://127.0.0.1:8000/v1/audio/transcriptions", accepted: true },
  { url: "http://localhost:8000/v1/audio/transcriptions", accepted: true },
  { url: "http://[::1]:8000/v1/audio/transcriptions", accepted: true },
  { url: "http://10.0.0.5:8000/v1/audio/transcriptions", accepted: true }, // leak-scan: allow
  { url: "http://172.16.0.5:8000/v1/audio/transcriptions", accepted: true }, // leak-scan: allow
  { url: "http://192.168.1.10:8000/v1/audio/transcriptions", accepted: true }, // leak-scan: allow
  { url: "http://[fd00::1]:8000/v1/audio/transcriptions", accepted: true },
  { url: "http://[fe80::1]:8000/v1/audio/transcriptions", accepted: true },
  { url: "http://printer.local:8000/v1/audio/transcriptions", accepted: false },
  { url: "http://printer:8000/v1/audio/transcriptions", accepted: false },
  { url: "http://box.tailnet.ts.net:8000/v1/audio/transcriptions", accepted: false },
  { url: "http://router.home.arpa:8000/v1/audio/transcriptions", accepted: false },
  { url: "http://app.localhost:8000/v1/audio/transcriptions", accepted: false },
  { url: "https://api.mistral.ai/v1/audio/transcriptions", accepted: false },
  { url: "http://8.8.8.8:8000/v1/audio/transcriptions", accepted: false },
  { url: "http://[::ffff:8.8.8.8]:8000/v1/audio/transcriptions", accepted: false },
])("engine url $url accepted: $accepted", ({ url, accepted }) => {
  const result = decodeVoiceSettings({ engine: { url, model: "speech-model" } });
  assert.strictEqual(Result.isSuccess(result), accepted);
  if (Result.isFailure(result))
    assert.include(result.failure.message, "Use the engine's IP address");
});

const PCM = new Uint8Array(40_000);

const fakeWhisper = Effect.acquireRelease(
  Effect.promise(async () => {
    const requests: Array<Array<{ type: string; data: unknown; bytes: number }>> = [];
    const server = NodeNet.createServer((socket) => {
      const events: Array<{ type: string; data: unknown; bytes: number }> = [];
      requests.push(events);
      let pending = Buffer.alloc(0);
      socket.on("data", (chunk) => {
        pending = Buffer.concat([pending, chunk]);
        for (let newline = pending.indexOf(10); newline >= 0; newline = pending.indexOf(10)) {
          const header = JSON.parse(pending.subarray(0, newline).toString());
          const end = newline + 1 + header.data_length + header.payload_length;
          if (pending.length < end) return;
          const data = pending.subarray(newline + 1, newline + 1 + header.data_length).toString();
          pending = pending.subarray(end);
          if (header.type === "describe") {
            socket.end('{"type":"info","data_length":0,"payload_length":0}\n');
            continue;
          }
          events.push({
            type: header.type,
            data: JSON.parse(data || "{}"),
            bytes: header.payload_length,
          });
          if (header.type !== "audio-stop") continue;
          const reply = JSON.stringify({ text: " Привіт " });
          socket.end(`{"type":"transcript","data_length":${Buffer.byteLength(reply)}}\n${reply}`);
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { server, requests, port: (server.address() as NodeNet.AddressInfo).port };
  }),
  ({ server }) => Effect.promise(() => new Promise((resolve) => server.close(resolve))),
);

// The STT host's forced command accepts only these exact bytes; any drift silently moves dictation to Whisper.
const NEMOTRON_READY = `sh -c 'curl -fsS --max-time 2 "$1"' ready 'http://127.0.0.1:8090/ready'`;
const NEMOTRON_STT = `sh -c 'set -u
tmp=$(mktemp) && wav=$(mktemp) || exit 1
trap '"'"'rm -f "$tmp" "$wav"'"'"' EXIT
base64 -d >"$tmp" || exit 1
if ! ffmpeg -nostdin -loglevel error -y -i "$tmp" -ac 1 -ar 16000 -c:a pcm_s16le -f wav "$wav"; then
  echo '"'"'{"error":{"type":"invalid_request_error","message":"unreadable audio"}}'"'"'
  exit 0
fi
curl -sS --connect-timeout 2 --max-time "$2" -F model=nemotron-transcribe -F response_format=json \\
  -F "file=@$wav;type=audio/wav" "$1/v1/audio/transcriptions"' stt 'http://127.0.0.1:8090' 21`;

interface Staged {
  readonly path: string;
  readonly text: string;
}
const fakeProcesses = (
  spawned: Array<string>,
  staged: Array<Staged>,
  remote: Array<string>,
  ffmpegExit: Effect.Effect<number> = Effect.succeed(0),
) =>
  ChildProcessSpawner.make((command) =>
    Effect.map(HostProcess.Platform, (platform) => {
      const name = command._tag === "StandardCommand" ? command.command : "pipe";
      spawned.push(name);
      if (command._tag === "StandardCommand" && name === "ssh") {
        // What sshd hands the forced command: the words after `-- host`, joined by spaces.
        remote.push(command.args.slice(command.args.indexOf("--") + 2).join(" "));
      }
      if (command._tag === "StandardCommand" && name === "ffmpeg") {
        const input = String(command.args[command.args.indexOf("-i") + 1] ?? "");
        const stat = NodeFS.statSync(input);
        staged.push({
          path: input,
          text: stat.isFile() ? NodeFS.readFileSync(input, "utf8") : "a pipe",
        });
        assert.strictEqual(stat.mode & 0o777, 0o600);
        // On Linux it is in RAM and already nameless, so a crash at this moment leaves nothing behind.
        if (platform === "linux")
          assert.match(NodeFS.readlinkSync(input), /^\/dev\/shm\/t3-voice-\S+ \(deleted\)$/);
      }
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        stdout: name === "ffmpeg" ? Stream.make(PCM) : Stream.empty,
        stderr: Stream.empty,
        all: Stream.empty,
        exitCode: (name === "ffmpeg" ? ffmpegExit : Effect.succeed(255)).pipe(
          Effect.map(ChildProcessSpawner.ExitCode),
        ),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.drain,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      });
    }),
  );

it.live("falls back to Whisper while Nemotron is down, and queues when both are", () =>
  Effect.gen(function* () {
    const whisper = yield* fakeWhisper;
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawned: Array<string> = [];
    const staged: Array<Staged> = [];
    const remote: Array<string> = [];
    let cloudKeyReads = 0;
    const settings = (port: number) =>
      fs.writeFileString(
        path.join(config.stateDir, "voice.json"),
        JSON.stringify({
          nemotron: {
            host: "nemotron.test",
            user: "stt",
            identityFile: "/nonexistent",
            url: "http://127.0.0.1:8090",
          },
          whisper: { host: "127.0.0.1", port },
        }),
      );
    yield* fs.makeDirectory(config.stateDir, { recursive: true });
    const speech = yield* SpeechToText.pipe(
      Effect.provide(
        layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(
                ChildProcessSpawner.ChildProcessSpawner,
                fakeProcesses(spawned, staged, remote),
              ),
              FetchHttpClient.layer,
              Layer.mock(ServerSecretStore.ServerSecretStore)({
                get: () =>
                  Effect.sync(() => {
                    cloudKeyReads += 1;
                    return Option.none();
                  }),
              }),
              ServerSettings.layerTest(),
            ),
          ),
        ),
      ),
    );
    // An MP4 may keep its index at the end, so ffmpeg gets a seekable file, never a pipe.
    const voice = {
      audio: new TextEncoder().encode("mp4 from iOS"),
      mimeType: "audio/mp4",
      fileName: "dictation.mp4",
    };

    yield* settings(whisper.port);
    const heard = yield* speech.transcribe({ ...voice, cloud: false });
    assert.deepEqual(heard, { text: "Привіт", backend: "whisper" });
    assert.deepEqual(spawned, ["ssh", "ffmpeg"]);
    assert.deepEqual(
      staged.map(({ text }) => text),
      ["mp4 from iOS"],
    );
    assert.deepEqual(whisper.requests, [
      [
        { type: "transcribe", data: {}, bytes: 0 },
        { type: "audio-start", data: { rate: 16000, width: 2, channels: 1 }, bytes: 0 },
        { type: "audio-chunk", data: { rate: 16000, width: 2, channels: 1 }, bytes: 32000 },
        { type: "audio-chunk", data: { rate: 16000, width: 2, channels: 1 }, bytes: 8000 },
        { type: "audio-stop", data: {}, bytes: 0 },
      ],
    ]);
    // Without a tmpfs to use, other systems keep the private temporary file.
    const elsewhere = yield* speech
      .transcribe({ ...voice, cloud: false, backend: "whisper" })
      .pipe(Effect.provideService(HostProcess.Platform, "darwin"));
    assert.strictEqual(elsewhere.backend, "whisper");
    assert.strictEqual(staged[1]?.text, "mp4 from iOS");
    assert.match(staged[1]?.path ?? "", /t3-voice-/);
    assert.isFalse(NodeFS.existsSync(staged[1]?.path ?? "/"));
    // Nemotron is configured but down, so the probe falls through to the Whisper describe event.
    assert.strictEqual(yield* speech.ready(), true);
    assert.deepEqual(remote, [NEMOTRON_STT, NEMOTRON_READY]);
    // A caller that names Nemotron gets no Whisper behind it.
    const whisperCalls = whisper.requests.length;
    assert.strictEqual(yield* speech.ready("nemotron"), false);
    const only = yield* speech
      .transcribe({ ...voice, cloud: false, backend: "nemotron" })
      .pipe(Effect.flip);
    assert.strictEqual(only.detail, "Nemotron did not answer.");
    assert.strictEqual(whisper.requests.length, whisperCalls);

    yield* settings(1);
    assert.strictEqual(yield* speech.ready(), false);
    const down = yield* speech.transcribe({ ...voice, cloud: false }).pipe(Effect.flip);
    assert.strictEqual(down.reason, "unavailable");

    const refused = yield* speech.transcribe({ ...voice, cloud: true }).pipe(
      Effect.provideService(CallPolicy, {
        ...CallPolicy.defaultValue(),
        outside: (service) => Effect.succeedSome(`Refused by policy: ${service}.`),
      }),
      Effect.flip,
    );
    assert.strictEqual(refused.reason, "unavailable");
    assert.include(refused.detail, "Refused by policy: cloud-speech.");
    assert.strictEqual(cloudKeyReads, 0);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-voice-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);

const openStaged = () =>
  NodeFS.readdirSync("/proc/self/fd").filter((fd) => {
    try {
      return NodeFS.readlinkSync(`/proc/self/fd/${fd}`).includes("t3-voice-");
    } catch {
      return false;
    }
  });

interface EngineRequest {
  readonly headers: NodeHttp.IncomingHttpHeaders;
  readonly body: string;
}
/** An OpenAI-style server on loopback. */
const fakeEngine = (
  status: number,
  body: string,
  location?: string,
  held?: (response: NodeHttp.ServerResponse) => boolean,
) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const requests: Array<EngineRequest> = [];
      const server = NodeHttp.createServer((request, response) => {
        const chunks: Array<Buffer> = [];
        request.on("data", (chunk) => chunks.push(chunk));
        request.on("end", () => {
          requests.push({
            headers: request.headers,
            body: Buffer.concat(chunks).toString("latin1"),
          });
          if (!held?.(response)) response.writeHead(status, location ? { location } : {}).end(body);
        });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as NodeNet.AddressInfo;
      return { server, requests, url: `http://127.0.0.1:${port}/v1/audio/transcriptions` };
    }),
    ({ server }) =>
      Effect.promise(() => {
        server.closeAllConnections();
        return new Promise((resolve) => server.close(resolve));
      }),
  );

const auth = Layer.mock(EnvironmentAuth.EnvironmentAuth)({
  authenticateHttpRequest: () => Effect.succeed({ scopes: [VOICE_TRANSCRIBE.scope] } as never),
});
const testServer = Layer.mergeAll(
  NodeHttpServer.layerTest,
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-voice-" }).pipe(
    Layer.provideMerge(NodeServices.layer),
  ),
  ServerSettings.layerTest(),
);
/** Interrupting it hangs up on the server. */
const dictate = Effect.fn("dictate")(function* (body: string, contentType: string) {
  const { address } = yield* HttpServer.HttpServer;
  const port = "port" in address ? address.port : 0;
  const response = yield* Effect.promise((signal) =>
    fetch(`http://localhost:${port}${VOICE_TRANSCRIBE.path}`, {
      method: "POST",
      headers: { "content-type": contentType },
      body,
      signal,
    }),
  );
  assert.strictEqual(response.headers.get("cache-control"), "no-store");
  return [response.status, yield* Effect.promise(() => response.json())];
});
const refusal = (status: number, code: string, message: string) => [
  status,
  { error: { code, message } },
];
const HEARD = [200, { text: "from the engine" }];
const WHISPER = [200, { text: "Привіт" }];

/** What NODE_USE_ENV_PROXY does to fetch: every host goes to the proxy, bar the test's own client. */
const environmentProxy = (url: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const previous = Undici.getGlobalDispatcher();
      const proxy = new Undici.EnvHttpProxyAgent({ httpProxy: url, noProxy: "localhost" });
      Undici.setGlobalDispatcher(proxy);
      return { previous, proxy };
    }),
    ({ previous, proxy }) =>
      Effect.promise(() => {
        Undici.setGlobalDispatcher(previous);
        return proxy.destroy();
      }),
  );

interface DictationCase {
  readonly name: string;
  readonly engine?: "off" | "redirects" | "public" | readonly [number, string];
  readonly whisper?: "off";
  readonly proxied?: true;
  readonly ffmpegExit?: number;
  readonly recording?: string;
  readonly contentType?: string;
  readonly expected: ReadonlyArray<unknown>;
  readonly engineCalls?: number;
  readonly whisperCalls?: number;
}

it.live.each<DictationCase>([
  { name: "the engine goes first", expected: HEARD, engineCalls: 1 },
  {
    name: "an environment proxy does not get the recording",
    proxied: true,
    expected: HEARD,
    engineCalls: 1,
  },
  { name: "Whisper steps in for a dead engine", engine: "off", expected: WHISPER, whisperCalls: 1 },
  {
    name: "Whisper steps in for a failing engine",
    engine: [500, "the recording said this"],
    expected: WHISPER,
    engineCalls: 1,
    whisperCalls: 1,
  },
  {
    name: "a redirect is not followed",
    engine: "redirects",
    expected: WHISPER,
    engineCalls: 1,
    whisperCalls: 1,
  },
  {
    name: "every engine down, and still not the cloud",
    engine: "off",
    whisper: "off",
    expected: refusal(503, "engine_down", "The speech engine is off or unreachable. Whisper"),
  },
  ...(
    [
      [503, 429, "busy", "is busy"],
      [413, 413, "too_long", "does not take a recording this long"],
      [400, 400, "bad_audio", "could not read the recording"],
    ] as const
  ).map(([answer, status, code, what]) => ({
    name: `the engine's HTTP ${answer} when Whisper is down too`,
    engine: [answer, "{}"] as const,
    whisper: "off" as const,
    expected: refusal(status, code, `The speech engine ${what} (HTTP ${answer}). Whisper`),
    engineCalls: 1,
  })),
  {
    name: "Whisper steps in for a busy engine",
    engine: [503, "{}"],
    expected: WHISPER,
    engineCalls: 1,
    whisperCalls: 1,
  },
  {
    name: "a public engine address turns speech off",
    engine: "public",
    expected: refusal(503, "engine_down", "Speech recognition is not set up on this server."),
  },
  {
    name: "silence",
    engine: [200, '{"text":" "}'],
    expected: refusal(422, "no_speech", "No speech was recognized."),
    engineCalls: 1,
  },
  {
    name: "audio ffmpeg cannot read for Whisper",
    engine: "off",
    ffmpegExit: 1,
    expected: refusal(400, "bad_audio", "The audio could not be read."),
  },
  {
    name: "an empty recording",
    recording: "",
    expected: refusal(400, "bad_audio", "The recording is empty."),
  },
  {
    name: "something that is not audio",
    contentType: "text/plain",
    expected: refusal(415, "unsupported_audio", "Send the recording as audio."),
  },
  {
    name: "an oversized body",
    recording: "x".repeat(VOICE_TRANSCRIBE.maxBytes + 1),
    expected: refusal(413, "too_long", "Recordings over 5 minutes are not transcribed."),
  },
])("dictation: $name", (test) =>
  Effect.gen(function* () {
    const whisper = yield* fakeWhisper;
    const elsewhere = yield* fakeEngine(200, '{"text":"from elsewhere"}');
    const engine = yield* test.engine === "redirects"
      ? fakeEngine(307, "", elsewhere.url)
      : fakeEngine(
          ...(typeof test.engine === "object"
            ? test.engine
            : ([200, '{"text":" from the engine "}'] as const)),
        );
    const urls = {
      off: "http://127.0.0.1:1/v1/audio/transcriptions",
      public: "https://api.mistral.ai/v1/audio/transcriptions",
    };
    const url = test.engine === "off" || test.engine === "public" ? urls[test.engine] : engine.url;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(stateDir, { recursive: true });
    yield* fs.writeFileString(
      `${stateDir}/voice.json`,
      JSON.stringify({
        engine: { url, model: "home-model" },
        whisper: { host: "127.0.0.1", port: test.whisper === "off" ? 1 : whisper.port },
        cloud: { url: elsewhere.url },
      }),
    );
    yield* Layer.build(
      HttpRouter.serve(VoiceHttp.layer, { disableLogger: true, disableListenLog: true }).pipe(
        Layer.provide(layer),
        Layer.provide(
          Layer.mergeAll(
            auth,
            FetchHttpClient.layer,
            Layer.succeed(
              ChildProcessSpawner.ChildProcessSpawner,
              fakeProcesses([], [], [], Effect.succeed(test.ffmpegExit ?? 0)),
            ),
            Layer.mock(ServerSecretStore.ServerSecretStore)({
              get: () => Effect.succeedSome(new TextEncoder().encode("cloud-key")),
            }),
          ),
        ),
      ),
    );
    if (test.proxied) yield* environmentProxy(new URL(elsewhere.url).origin);
    const [status, body] = yield* dictate(
      test.recording ?? "a recording",
      test.contentType ?? "audio/mp4",
    );
    assert.strictEqual(status, test.expected[0]);
    // Whisper's own words end the message when it is down too.
    if (test.whisper === "off")
      assert.include(JSON.stringify(body), JSON.stringify(test.expected[1]).slice(1, -3));
    else assert.deepEqual(body, test.expected[1]);
    assert.strictEqual(engine.requests.length, test.engineCalls ?? 0);
    assert.strictEqual(whisper.requests.length, test.whisperCalls ?? 0);
    assert.strictEqual(elsewhere.requests.length, 0);
    for (const request of engine.requests) {
      assert.isUndefined(request.headers.authorization);
      assert.isAbove(Number(request.headers["content-length"]), 0);
      assert.match(request.body, /name="model"\r\n\r\nhome-model\r\n/);
      assert.match(
        request.body,
        /filename="dictation\.mp4"\r\ncontent-type: audio\/mp4\r\n\r\na recording\r\n/i,
      );
    }
    assert.deepEqual(openStaged(), []);
  }).pipe(Effect.scoped, Effect.provide(testServer)),
);

it.live.each([
  { reason: "timeout", expected: refusal(504, "timeout", "detail") },
  { reason: "too-long", expected: refusal(413, "too_long", "detail") },
] as const)("dictation answers $reason with its own code", ({ reason, expected }) =>
  Effect.gen(function* () {
    yield* Layer.build(
      HttpRouter.serve(VoiceHttp.layer, { disableLogger: true, disableListenLog: true }).pipe(
        Layer.provide(
          Layer.merge(
            auth,
            Layer.mock(SpeechToText)({
              configured: () => Effect.succeed(false),
              transcribe: () => Effect.fail(new SpeechError({ reason, detail: "detail" })),
            }),
          ),
        ),
      ),
    );
    assert.deepEqual(yield* dictate("a recording", "audio/webm;codecs=opus"), expected);
  }).pipe(Effect.scoped, Effect.provide(testServer)),
);

it.effect("the route answers within 85 seconds when the engine is set", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    yield* Layer.build(
      HttpRouter.serve(VoiceHttp.layer, { disableLogger: true, disableListenLog: true }).pipe(
        Layer.provide(
          Layer.merge(
            auth,
            Layer.mock(SpeechToText)({
              configured: (backend) => Effect.succeed(backend === "engine"),
              transcribe: () =>
                Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
            }),
          ),
        ),
      ),
    );
    const answer = yield* dictate("a recording", "audio/mp4").pipe(Effect.forkChild);
    yield* Deferred.await(started);
    yield* TestClock.adjust("85 seconds");
    assert.deepEqual(
      yield* Fiber.join(answer),
      refusal(504, "timeout", "Speech recognition took too long to answer."),
    );
  }).pipe(Effect.scoped, Effect.provide(testServer)),
);

const speechWith = (
  http: HttpClient.HttpClient,
  ffmpegExit: Effect.Effect<number> = Effect.succeed(0),
  staged: Array<Staged> = [],
) =>
  SpeechToText.pipe(
    Effect.provide(
      layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(HttpClient.HttpClient, http),
            Layer.succeed(
              ChildProcessSpawner.ChildProcessSpawner,
              fakeProcesses([], staged, [], ffmpegExit),
            ),
            Layer.mock(ServerSecretStore.ServerSecretStore)({
              get: () => Effect.succeedSome(new TextEncoder().encode("cloud-key")),
            }),
          ),
        ),
      ),
    ),
  );
/** For a test that reaches a local server; the test server's own client rewrites URLs. */
const fetchClient = HttpClient.HttpClient.pipe(Effect.provide(FetchHttpClient.layer));
const note = {
  audio: new Uint8Array([1]),
  mimeType: "audio/ogg",
  fileName: "voice.ogg",
  cloud: true,
};

it.live.each([
  { status: 200, reason: "ok", detail: "" },
  { status: 401, reason: "unavailable", detail: "refused the speech key" },
  { status: 402, reason: "unavailable", detail: "has no credit left" },
  { status: 429, reason: "unavailable", detail: "is over its rate limit or quota" },
  { status: 503, reason: "unavailable", detail: "could not transcribe right now" },
  { status: 400, reason: "rejected", detail: "did not accept the recording" },
])("the cloud opt-in reads HTTP $status by its status", ({ status, reason, detail }) =>
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(stateDir, { recursive: true });
    yield* fs.writeFileString(
      `${stateDir}/voice.json`,
      JSON.stringify({ cloud: { url: "https://speech.example/v1/audio/transcriptions" } }),
    );
    // OpenAI answers a bad key and a bad file with this same type.
    const body =
      status === 200 ? '{"text":"hi"}' : '{"error":{"type":"invalid_request_error","message":"x"}}';
    const speech = yield* speechWith(
      HttpClient.make((request) =>
        Effect.map(Effect.serviceOption(FetchHttpClient.RequestInit), (init) => {
          assert.strictEqual(Option.getOrUndefined(init)?.redirect, "error");
          return HttpClientResponse.fromWeb(request, new Response(body, { status }));
        }),
      ),
    );
    assert.strictEqual(yield* speech.cloudHost, "speech.example");
    const result = yield* speech.transcribe(note).pipe(Effect.result);
    if (result._tag === "Success")
      return assert.deepEqual(result.success, { text: "hi", backend: "cloud" });
    assert.strictEqual(result.failure.reason, reason);
    assert.strictEqual(result.failure.detail, `speech.example ${detail} (HTTP ${status}).`);
  }).pipe(Effect.provide(testServer)),
);

it.live("the engine gets the Shared dictionary as its prompt, read on every request", () =>
  Effect.gen(function* () {
    const engine = yield* fakeEngine(200, '{"text":"from the engine"}');
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const settings = yield* ServerSettings.ServerSettingsService;
    yield* fs.makeDirectory(stateDir, { recursive: true });
    yield* fs.writeFileString(
      `${stateDir}/voice.json`,
      JSON.stringify({ engine: { url: engine.url, model: "home-model" } }),
    );
    const speech = yield* speechWith(yield* fetchClient);
    const projectId = ProjectId.make("dictionary-project");
    const ask = speech.transcribe({ ...note, cloud: false });
    const askForProject = speech.transcribe({ ...note, cloud: false, projectId });

    yield* ask;
    yield* settings.updateSettings({
      speechProjectCustomWords: [
        { term: "Effect", aliases: ["a fact"] },
        { term: "T3 Code", aliases: [] },
      ],
    });
    yield* ask;
    yield* settings.updateSettings({
      projectSettingsOverrides: {
        [projectId]: { speechProjectCustomWords: [{ term: "Kubernetes", aliases: [] }] },
      },
    });
    yield* askForProject;
    yield* ask;
    yield* settings.updateSettings({ speechProjectCustomWords: [] });
    yield* ask;

    assert.deepEqual(
      engine.requests.map(({ body }) => /name="prompt"\r\n\r\n([^\r]*)\r\n/.exec(body)?.[1]),
      [undefined, "Effect, T3 Code", "Kubernetes", "Effect, T3 Code", undefined],
    );
  }).pipe(Effect.scoped, Effect.provide(testServer)),
);

it.live.each([
  { stage: "ffmpeg", platform: "linux" },
  { stage: "ffmpeg", platform: "darwin" },
  { stage: "engine", platform: "linux" },
] as const)(
  "a client that hangs up while the $stage works on $platform stops the job and frees the next one",
  ({ stage, platform }) =>
    Effect.gen(function* () {
      const working = yield* Deferred.make<void>();
      const stopped = yield* Deferred.make<void>();
      let hang = true;
      const staged: Array<Staged> = [];
      // Never finishes for the first caller; the second gets an answer.
      const ffmpeg = Effect.suspend(() =>
        hang && stage === "ffmpeg"
          ? Deferred.succeed(working, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Deferred.succeed(stopped, undefined)),
            )
          : Effect.succeed(0),
      );
      const engine = yield* fakeEngine(200, '{"text":"Привіт"}', undefined, (response) => {
        if (!hang) return false;
        // Closing is the only way this request ends.
        response.once("close", () => Deferred.doneUnsafe(stopped, Effect.void));
        Deferred.doneUnsafe(working, Effect.void);
        return true;
      });
      const whisper = yield* fakeWhisper;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* fs.writeFileString(
        `${stateDir}/voice.json`,
        JSON.stringify(
          stage === "engine"
            ? { engine: { url: engine.url, model: "home-model" } }
            : { whisper: { host: "127.0.0.1", port: whisper.port } },
        ),
      );
      const speech = yield* speechWith(yield* fetchClient, ffmpeg, staged);
      yield* Layer.build(
        HttpRouter.serve(VoiceHttp.layer, { disableLogger: true, disableListenLog: true }).pipe(
          Layer.provide(Layer.merge(auth, Layer.succeed(SpeechToText, speech))),
        ),
      );
      const caller = yield* dictate("first", "audio/mp4").pipe(Effect.forkChild);
      yield* Deferred.await(working);
      yield* Fiber.interrupt(caller);
      yield* Deferred.await(stopped);
      hang = false;
      assert.deepEqual(yield* dictate("second", "audio/mp4"), WHISPER);
      assert.deepEqual(openStaged(), []);
      assert.strictEqual(staged.length, stage === "ffmpeg" ? 2 : 0);
      if (platform !== "linux")
        for (const { path } of staged) {
          assert.match(path, /t3-voice-/);
          assert.isFalse(NodeFS.existsSync(path));
        }
    }).pipe(
      Effect.scoped,
      Effect.provide(testServer),
      Effect.provideService(HostProcess.Platform, platform),
    ),
);
