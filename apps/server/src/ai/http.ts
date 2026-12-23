import {
  AI_ENDPOINTS,
  type AuthEnvironmentScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  HttpRouter,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/http";
import { authenticateHttpScope } from "../auth/http.ts";
import { AiConnections, type AiWriteError } from "./AiConnections.ts";
import { AiError, type AiErrorCode } from "./AiError.ts";
import { AiPresets } from "./AiPresets.ts";

const STATUS: Readonly<Record<AiErrorCode, number>> = {
  invalid: 400,
  address_invalid: 400,
  address_insecure: 400,
  unknown_item: 404,
  name_taken: 409,
  managed_elsewhere: 409,
  connection_in_use: 409,
  preset_in_use: 409,
  not_local: 409,
  sign_in_expired: 410,
  sign_in_failed: 422,
  key_rejected: 422,
  connection_refused: 422,
  connection_timeout: 422,
  wrong_api: 422,
  model_unavailable: 422,
  cannot_run_bots: 422,
  fallback_invalid: 422,
  busy: 429,
  model_down: 503,
};

const failure = (status: number, code: string, message: string) =>
  HttpServerResponse.jsonUnsafe({ error: { code, message } }, { status });

export const refusal = (error: AiWriteError) => {
  if (error._tag === "AiError") return failure(STATUS[error.code], error.code, error.message);
  if (error._tag === "AiChangedElsewhereError")
    return failure(409, "changed_elsewhere", error.message);
  return HttpServerResponse.jsonUnsafe({ error: { message: error.message } }, { status: 500 });
};

const route = <P extends Schema.Top, S extends Schema.Top>(
  endpoint: {
    readonly path: HttpRouter.PathInput;
    readonly payload: P;
    readonly success: S;
    readonly scope: AuthEnvironmentScope;
  },
  handle: (payload: P["Type"]) => Effect.Effect<S["Type"], AiWriteError>,
) => {
  const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(endpoint.payload));
  const encode = Schema.encodeEffect(endpoint.success);
  return HttpRouter.add(
    "POST",
    endpoint.path,
    Effect.gen(function* () {
      // These change providers and their sign-ins, which need this scope everywhere else too.
      yield* endpoint.scope === AuthSettingsWriteScope
        ? authenticateHttpScope(endpoint.scope, AuthProvidersManageScope)
        : authenticateHttpScope(endpoint.scope);
      const request = yield* HttpServerRequest.HttpServerRequest;
      // A decoding error quotes the body, which may hold a key, so it is dropped here.
      const payload = yield* request.text.pipe(Effect.flatMap(decode), Effect.option);
      if (Option.isNone(payload)) return refusal(new AiError({ code: "invalid" }));
      const answer = yield* handle(payload.value);
      return HttpServerResponse.jsonUnsafe(yield* encode(answer).pipe(Effect.orDie));
    }).pipe(
      Effect.catchTags({
        AiError: (error) => Effect.succeed(refusal(error)),
        AiChangedElsewhereError: (error) => Effect.succeed(refusal(error)),
        AiStoreUnreadableError: (error) => Effect.succeed(refusal(error)),
        AiStoreWriteError: (error) => Effect.succeed(refusal(error)),
        EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
        EnvironmentInternalError: HttpServerRespondable.toResponse,
        EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
      }),
    ),
  );
};

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const connections = yield* AiConnections;
    const presets = yield* AiPresets;
    return Layer.mergeAll(
      route(AI_ENDPOINTS.state, () => connections.state),
      route(AI_ENDPOINTS.test, connections.test),
      route(AI_ENDPOINTS.models, connections.models),
      route(AI_ENDPOINTS.saveConnection, connections.save),
      route(AI_ENDPOINTS.removeConnection, connections.remove),
      route(AI_ENDPOINTS.signIn, connections.signIn),
      route(AI_ENDPOINTS.complete, connections.complete),
      route(AI_ENDPOINTS.savePreset, presets.save),
      route(AI_ENDPOINTS.removePreset, presets.remove),
      route(AI_ENDPOINTS.setUsedFor, presets.setUsedFor),
      route(AI_ENDPOINTS.setBotModel, presets.setBotModel),
    );
  }),
);
