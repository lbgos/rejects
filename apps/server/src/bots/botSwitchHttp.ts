import { AuthProvidersManageScope, BOT_SWITCH_ENDPOINT } from "@t3tools/contracts";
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
import { BotSwitch, type BotSwitchShape } from "./BotSwitch.ts";
import { makeStopBotWork } from "./stopBotWork.ts";

const failure = (status: number, code: string, message: string) =>
  HttpServerResponse.jsonUnsafe({ error: { code, message } }, { status });

const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(BOT_SWITCH_ENDPOINT.payload));

/** The hub's push. `stop` ends the bot work that already runs. */
export const route = <E>(botSwitch: BotSwitchShape, stop: Effect.Effect<void, E>) =>
  HttpRouter.add(
    "POST",
    BOT_SWITCH_ENDPOINT.path,
    Effect.gen(function* () {
      yield* authenticateHttpScope(BOT_SWITCH_ENDPOINT.scope, AuthProvidersManageScope);
      const request = yield* HttpServerRequest.HttpServerRequest;
      const payload = yield* request.text.pipe(Effect.flatMap(decode), Effect.option);
      if (Option.isNone(payload)) {
        return failure(400, "invalid", "Something here is not valid. Check it and try again.");
      }
      return HttpServerResponse.jsonUnsafe(yield* botSwitch.set(payload.value, stop));
    }).pipe(
      Effect.catchTags({
        StaleSwitchError: ({ message }) => Effect.succeed(failure(409, "stale_revision", message)),
        BotSwitchWriteError: ({ message }) =>
          Effect.succeed(HttpServerResponse.jsonUnsafe({ error: { message } }, { status: 500 })),
        EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
        EnvironmentInternalError: HttpServerRespondable.toResponse,
        EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
      }),
    ),
  );

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const stopBotWork = yield* makeStopBotWork;
    return route(yield* BotSwitch, stopBotWork());
  }),
);
