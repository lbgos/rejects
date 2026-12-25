import { VOICE_TRANSCRIBE, type VoiceErrorCode } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import {
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
  HttpServerRespondable,
} from "effect/http";
import { authenticateHttpScope } from "../auth/http.ts";
import * as SpeechToText from "./SpeechToText.ts";

const STATUS: Record<VoiceErrorCode, number> = {
  unsupported_audio: 415,
  too_long: 413,
  bad_audio: 400,
  no_speech: 422,
  busy: 429,
  engine_down: 503,
  timeout: 504,
};
const failure = (code: VoiceErrorCode, message: string) =>
  HttpServerResponse.jsonUnsafe({ error: { code, message } }, { status: STATUS[code] });

/** What MediaRecorder writes: WebM or Ogg Opus, MP4 AAC on iOS; some browsers label it video. */
const RECORDING = /^(?:audio\/[\w.+-]+|video\/(?:webm|mp4))$/;

const CODE: Record<SpeechToText.SpeechError["reason"], VoiceErrorCode> = {
  off: "engine_down",
  unavailable: "engine_down",
  busy: "busy",
  timeout: "timeout",
  rejected: "bad_audio",
  "too-long": "too_long",
  empty: "no_speech",
};

const TOO_LONG = `Recordings over ${VOICE_TRANSCRIBE.maxSeconds / 60} minutes are not transcribed.`;

/** With an engine set the route answers within 85 seconds, fallbacks included. */
const ENGINE_ANSWER_MS = 84_000;

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const speech = yield* SpeechToText.SpeechToText;
    return HttpRouter.add(
      "POST",
      VOICE_TRANSCRIBE.path,
      Effect.gen(function* () {
        yield* authenticateHttpScope(VOICE_TRANSCRIBE.scope);
        const request = yield* HttpServerRequest.HttpServerRequest;
        const mimeType = (request.headers["content-type"] ?? "")
          .split(";")[0]!
          .trim()
          .toLowerCase();
        if (!RECORDING.test(mimeType))
          return failure("unsupported_audio", "Send the recording as audio.");
        if (Number(request.headers["content-length"] ?? 0) > VOICE_TRANSCRIBE.maxBytes)
          return failure("too_long", TOO_LONG);
        const answer = Effect.gen(function* () {
          const chunks: Uint8Array[] = [];
          let bytes = 0;
          const read = yield* request.stream.pipe(
            Stream.runForEach((chunk) => {
              bytes += chunk.length;
              if (bytes > VOICE_TRANSCRIBE.maxBytes) return Effect.fail("too-long" as const);
              chunks.push(chunk);
              return Effect.void;
            }),
            Effect.result,
          );
          if (read._tag === "Failure")
            return read.failure === "too-long"
              ? failure("too_long", TOO_LONG)
              : failure("bad_audio", "Could not read the recording.");
          if (bytes === 0) return failure("bad_audio", "The recording is empty.");
          const result = yield* speech
            .transcribe({
              audio: Buffer.concat(chunks),
              mimeType,
              fileName: `dictation.${mimeType.split("/")[1]}`,
              // The paid fallback stays a Telegram opt-in; dictation uses the local backends only.
              cloud: false,
            })
            .pipe(Effect.result);
          if (result._tag === "Failure")
            return failure(CODE[result.failure.reason], result.failure.message);
          yield* Effect.logInfo("voice.dictation", { backend: result.success.backend, bytes });
          return HttpServerResponse.jsonUnsafe({ text: result.success.text });
        });
        if (!(yield* speech.configured("engine"))) return yield* answer;
        return yield* answer.pipe(
          Effect.timeoutOrElse({
            duration: ENGINE_ANSWER_MS,
            orElse: () =>
              Effect.succeed(failure("timeout", "Speech recognition took too long to answer.")),
          }),
        );
      }).pipe(
        Effect.catchTags({
          EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
          EnvironmentInternalError: HttpServerRespondable.toResponse,
          EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
        }),
        Effect.map(HttpServerResponse.setHeader("cache-control", "no-store")),
      ),
    );
  }),
);
