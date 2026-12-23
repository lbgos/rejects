import { BOTS_OFF_MESSAGE, PRIVATE_CHAT_ENDPOINTS } from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  HttpIncomingMessage,
  HttpRouter,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/http";
import { authenticateHttpScope } from "../auth/http.ts";
import type { BotsOffError } from "../bots/BotSwitch.ts";
import { PrivateChat, type PrivateChatError } from "./PrivateChat.ts";

/** The largest request the contract allows: 700,000 bytes of files as base64, and escaped text. */
const BODY_MAX_BYTES = 1_500_000;

const STATUS = {
  private_not_set: 409,
  not_local: 409,
  local_down: 503,
  busy: 429,
  private_gone: 410,
  turn_running: 409,
  attachment_refused: 422,
  chat_full: 413,
  model_unavailable: 422,
} as const satisfies Record<PrivateChatError["code"], number>;

const failure = (status: number, code: string, message: string) =>
  HttpServerResponse.jsonUnsafe({ error: { code, message } }, { status });

type Endpoints = typeof PRIVATE_CHAT_ENDPOINTS;

const route = <Name extends keyof Endpoints>(
  name: Name,
  handle: (
    payload: Endpoints[Name]["payload"]["Type"],
  ) => Effect.Effect<Endpoints[Name]["success"]["Type"], PrivateChatError | BotsOffError>,
) => {
  const { path, payload, scope } = PRIVATE_CHAT_ENDPOINTS[name];
  const decode = Schema.decodeUnknownEffect(
    Schema.fromJsonString(payload as Schema.Codec<Endpoints[Name]["payload"]["Type"]>),
  );
  return HttpRouter.add(
    "POST",
    path,
    Effect.gen(function* () {
      yield* authenticateHttpScope(scope);
      const request = yield* HttpServerRequest.HttpServerRequest;
      // The error would quote the request, so it goes no further.
      const body = yield* request.text.pipe(
        Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(BODY_MAX_BYTES)),
        Effect.flatMap(decode),
        Effect.option,
      );
      if (Option.isNone(body))
        return failure(400, "invalid", "Something here is not valid. Check it and try again.");
      return HttpServerResponse.jsonUnsafe(yield* handle(body.value));
    }).pipe(
      Effect.catchTags({
        PrivateChatError: ({ code, message }) =>
          Effect.succeed(failure(STATUS[code], code, message)),
        BotsOffError: () => Effect.succeed(failure(403, "bots_off", BOTS_OFF_MESSAGE)),
        EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
        EnvironmentInternalError: HttpServerRespondable.toResponse,
        EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
      }),
      // A defect would be logged with whatever it carries.
      Effect.catchDefect(() => Effect.succeed(HttpServerResponse.empty({ status: 500 }))),
      Effect.withTracerEnabled(false),
    ),
  );
};

const taken = { ok: true } as const;

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const chat = yield* PrivateChat;
    return Layer.mergeAll(
      route("open", () => chat.open),
      route("send", (request) => chat.send(request).pipe(Effect.as(taken))),
      route("events", chat.events),
      route("control", (request) => chat.control(request).pipe(Effect.as(taken))),
    );
  }),
);
