// @effect-diagnostics nodeBuiltinImport:off - Effect's clients look names up and can use a proxy.
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Sse from "effect/encoding/Sse";
import type { PrivateTarget } from "./PrivateModel.ts";

const CONNECT_WITHIN = "5 seconds";
/** To the first word while a model loads, and between two words after it. */
const WORD_WITHIN = "5 minutes";
const LOADING_RETRY = "2 seconds";
const MIN_TEMPERATURE = 0.6;
const DEFAULT_TEMPERATURE = 1;
const BODY_MAX_CHARS = 1024 * 1024;

/** It has no cause on purpose: an HTTP client's error can carry the request with the person's words. */
export class PrivateModelError extends Schema.TaggedError<PrivateModelError>()(
  "PrivateModelError",
  { reason: Schema.Literals(["down", "loading", "wrong_model", "full"]) },
) {
  override get message(): string {
    return "The private model did not answer.";
  }
}
const down = new PrivateModelError({ reason: "down" });
const loading = new PrivateModelError({ reason: "loading" });
const wrongModel = new PrivateModelError({ reason: "wrong_model" });
const full = new PrivateModelError({ reason: "full" });

export type PrivateMessage =
  | {
      readonly role: "user";
      readonly text: string;
      /** Data URLs. */
      readonly pictures: ReadonlyArray<string>;
    }
  | { readonly role: "assistant"; readonly text: string };

const Models = Schema.Struct({ data: Schema.Array(Schema.Struct({ id: Schema.String })) });
const decodeModels = Schema.decodeUnknownOption(Schema.fromJsonString(Models));
// The ranges a connection may have to count as Local.
const PRIVATE = new NodeNet.BlockList();
for (const [network, prefix] of [
  ["10.0.0.0", 8], // leak-scan: allow
  ["100.64.0.0", 10], // leak-scan: allow
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12], // leak-scan: allow
  ["192.168.0.0", 16], // leak-scan: allow
] as const)
  PRIVATE.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of [
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
] as const)
  PRIVATE.addSubnet(network, prefix, "ipv6");

/** False for a public address, and for a name, which would be looked up again. */
export const isPrivateAddress = (address: string) => {
  const bare = address.split("%", 1)[0]!;
  const family = NodeNet.isIP(bare);
  return family !== 0 && PRIVATE.check(bare, family === 4 ? "ipv4" : "ipv6");
};

const nullable = <S extends Schema.Top>(schema: S) => Schema.optionalKey(Schema.NullOr(schema));
const Chunk = Schema.Struct({
  model: nullable(Schema.String),
  choices: Schema.Array(
    Schema.Struct({
      delta: nullable(
        Schema.Struct({
          content: nullable(Schema.String),
          reasoning_content: nullable(Schema.String),
          reasoning: nullable(Schema.String),
        }),
      ),
      finish_reason: nullable(Schema.String),
    }),
  ),
});
const decodeChunk = Schema.decodeUnknownOption(Schema.fromJsonString(Chunk));

/**
 * One request to the target's checked address. Node's own client follows no redirect, and an agent
 * of its own takes no proxy from the environment. Closing the scope cuts the connection.
 */
const request = (target: PrivateTarget, method: "GET" | "POST", path: string, body?: string) =>
  Effect.acquireRelease(
    Effect.try({
      try: () => {
        const connected = Deferred.makeUnsafe<void, PrivateModelError>();
        const response = Deferred.makeUnsafe<NodeHttp.IncomingMessage, PrivateModelError>();
        const secure = target.scheme === "https";
        const bareHost = target.host.replace(/^\[|\]$/g, "");
        const call = (secure ? NodeHttps : NodeHttp).request({
          host: target.address,
          port: target.port,
          method,
          path: `${target.basePath}${path}`,
          agent: false,
          ...(secure ? { servername: NodeNet.isIP(bareHost) === 0 ? bareHost : "" } : {}),
          headers: {
            host: `${NodeNet.isIPv6(bareHost) ? `[${bareHost}]` : bareHost}:${target.port}`,
            ...(target.key === undefined
              ? {}
              : { authorization: `Bearer ${Redacted.value(target.key)}` }),
            ...(body === undefined
              ? {}
              : {
                  "content-type": "application/json",
                  "content-length": Buffer.byteLength(body),
                }),
          },
        });
        call.on("error", () => {
          Deferred.doneUnsafe(connected, Effect.fail(down));
          Deferred.doneUnsafe(response, Effect.fail(down));
        });
        call.on("socket", (socket) =>
          socket.once(secure ? "secureConnect" : "connect", () =>
            Deferred.doneUnsafe(connected, Effect.void),
          ),
        );
        call.on("response", (answer) => {
          // Without a listener, a connection that breaks mid-answer ends the whole server.
          answer.on("error", () => undefined);
          Deferred.doneUnsafe(response, Effect.succeed(answer));
        });
        call.end(body);
        return {
          connected: Deferred.await(connected).pipe(
            Effect.timeoutOrElse({ duration: CONNECT_WITHIN, orElse: () => Effect.fail(down) }),
          ),
          response: Deferred.await(response),
          cut: Effect.sync(() => call.destroy()),
        };
      },
      // Node refuses a header or path it can't send, such as a key with a line break.
      catch: () => down,
    }),
    ({ cut }) => cut,
  );

const chunks = (response: NodeHttp.IncomingMessage) =>
  Stream.fromAsyncIterable<Uint8Array, PrivateModelError>(response, () => down).pipe(
    Stream.decodeText(),
  );

const readBody = (response: NodeHttp.IncomingMessage) =>
  chunks(response).pipe(
    Stream.runFoldEffect(
      () => "",
      (body, chunk) =>
        body.length + chunk.length > BODY_MAX_CHARS
          ? Effect.fail(down)
          : Effect.succeed(body + chunk),
    ),
  );

/**
 * The other names in the server's model list. Fails with `loading` while the server cannot tell yet
 * and with `wrong_model` if the target's model is not in the list. Untraced, like everything here:
 * a span would record when someone had a private chat.
 */
const otherModels = Effect.fnUntraced(function* (
  target: PrivateTarget,
  connected: Effect.Effect<void>,
) {
  const call = yield* request(target, "GET", "/models");
  yield* call.connected;
  yield* connected;
  const response = yield* call.response;
  if (response.statusCode === 503) return yield* loading;
  if (response.statusCode !== 200) return yield* down;
  const models = decodeModels(yield* readBody(response));
  if (Option.isNone(models)) return yield* down;
  const names = new Set(models.value.data.map(({ id }) => id));
  const chosen = [...names].filter(target.isChosen);
  if (chosen.length === 0) return yield* wrongModel;
  for (const name of chosen) names.delete(name);
  return names;
}, Effect.scoped);

/** Fails unless the server answers and has the model. A server that is still loading counts as up. */
export const checkModel = (target: PrivateTarget) =>
  otherModels(target, Effect.void).pipe(
    Effect.asVoid,
    Effect.catchIf(
      ({ reason }) => reason === "loading",
      () => Effect.void,
    ),
    Effect.timeoutOrElse({ duration: CONNECT_WITHIN, orElse: () => Effect.fail(down) }),
  );

const requestBody = (
  { model, reasoningEffort, sampling }: PrivateTarget,
  messages: ReadonlyArray<PrivateMessage>,
) =>
  JSON.stringify({
    // By name, so a settings object that also has a token limit cannot bring it in.
    temperature: Math.max(MIN_TEMPERATURE, sampling.temperature ?? DEFAULT_TEMPERATURE),
    top_p: sampling.top_p,
    top_k: sampling.top_k,
    min_p: sampling.min_p,
    repetition_penalty: sampling.repetition_penalty,
    presence_penalty: sampling.presence_penalty,
    model,
    stream: true,
    // No token limit is sent, so nothing cuts the reasoning or the answer short.
    chat_template_kwargs: { enable_thinking: true },
    reasoning_effort: reasoningEffort,
    messages: messages.map((message) =>
      message.role === "assistant" || message.pictures.length === 0
        ? { role: message.role, content: message.text }
        : {
            role: message.role,
            content: [
              ...message.pictures.map((url) => ({ type: "image_url", image_url: { url } })),
              ...(message.text === "" ? [] : [{ type: "text", text: message.text }]),
            ],
          },
    ),
  });

/** A step of the answer. Its text is empty while the model only reasons. */
interface Step {
  readonly text: string;
  readonly end: boolean;
}

const readEvent = (others: ReadonlySet<string>, data: string) => {
  if (data.trim() === "[DONE]") return Result.succeed<Step>({ text: "", end: true });
  const chunk = decodeChunk(data);
  if (Option.isNone(chunk)) return Result.fail(down);
  const { model, choices } = chunk.value;
  // A server may answer under an alias or a file name, so only another model of its list is wrong.
  if (model && others.has(model)) return Result.fail(wrongModel);
  const choice = choices[0];
  if (choice?.finish_reason === "length") return Result.fail(full);
  const text = choice?.delta?.content ?? "";
  const reasoning = choice?.delta?.reasoning_content ?? choice?.delta?.reasoning ?? "";
  const end = Boolean(choice?.finish_reason);
  return Result.succeed<Step | undefined>(
    text === "" && reasoning === "" && !end ? undefined : { text, end },
  );
};

const steps = (others: ReadonlySet<string>, response: NodeHttp.IncomingMessage) =>
  Stream.suspend(() => {
    let found: string[] = [];
    const parser = Sse.makeParser((event) => {
      if (event._tag === "Event") found.push(event.data);
    });
    return chunks(response).pipe(
      Stream.mapEffect((chunk) => {
        if (parser.feed(chunk) !== undefined) return Effect.fail(down);
        const events = found;
        found = [];
        return Effect.succeed(events);
      }),
      Stream.flattenIterable,
      Stream.mapEffect((data) => Effect.fromResult(readEvent(others, data))),
      Stream.filter((step) => step !== undefined),
    );
  });

/** `connected` runs once the server takes a connection, before anything is answered. */
export const answer = (
  target: PrivateTarget,
  messages: ReadonlyArray<PrivateMessage>,
  connected: Effect.Effect<void>,
) => {
  const body = requestBody(target, messages);
  const attempt = Effect.gen(function* () {
    // Before every message, so a server that changed its model since never gets the words.
    const others = yield* otherModels(target, connected);
    const call = yield* request(target, "POST", "/chat/completions", body);
    yield* call.connected;
    const response = yield* call.response;
    const status = response.statusCode ?? 0;
    if (status === 503) {
      yield* call.cut;
      return yield* loading;
    }
    if (status === 404) return yield* wrongModel;
    if (status === 400 || status === 413)
      return yield* /context/i.test(yield* readBody(response)) ? full : down;
    if (status !== 200 || !/^text\/event-stream\b/i.test(response.headers["content-type"] ?? ""))
      return yield* down;
    return steps(others, response);
  }).pipe(
    Effect.retry({
      while: ({ reason }) => reason === "loading",
      schedule: Schedule.spaced(LOADING_RETRY),
    }),
  );
  return Stream.unwrap(attempt).pipe(
    // An answer that ends without saying so was cut off.
    Stream.concat(Stream.fail(down)),
    Stream.timeoutOrElse({ duration: WORD_WITHIN, orElse: () => Stream.fail(down) }),
    Stream.takeUntil(({ end }) => end),
  );
};
