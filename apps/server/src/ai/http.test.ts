import { assert, describe, it } from "@effect/vitest";
import {
  AI_ENDPOINTS,
  AuthEnvironmentScopes,
  AuthSessionId,
  type AiConnectionSaveRequest,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpRouter } from "effect/http";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { AiConnections } from "./AiConnections.ts";
import { AiError } from "./AiError.ts";
import { AiChangedElsewhereError, AiStoreWriteError } from "./AiStore.ts";
import * as AiHttp from "./http.ts";

const PLANTED_KEY = "not-a-real-key-4c2e";
const save = { revision: 12, kind: "server", name: "Shed", key: PLANTED_KEY } as const;
const failures: Readonly<Record<string, AiError | AiChangedElsewhereError | AiStoreWriteError>> = {
  taken: new AiError({ code: "name_taken", subject: "Workshop" }),
  stale: new AiChangedElsewhereError(),
  disk: new AiStoreWriteError({ cause: new Error(PLANTED_KEY) }),
};

const decodeScopes = Schema.decodeUnknownSync(AuthEnvironmentScopes);
const serve = Effect.gen(function* () {
  const reached: Array<AiConnectionSaveRequest> = [];
  const { handler } = yield* Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        AiHttp.layer.pipe(
          Layer.provide(
            Layer.mock(AiConnections)({
              save: (request) => {
                reached.push(request);
                return Effect.fail(failures[request.name] ?? new AiError({ code: "invalid" }));
              },
            }),
          ),
          Layer.provideMerge(
            Layer.mock(EnvironmentAuth.EnvironmentAuth)({
              authenticateHttpRequest: (request) =>
                Effect.succeed({
                  sessionId: AuthSessionId.make("session-1"),
                  subject: "test",
                  method: "bearer-access-token",
                  scopes: decodeScopes((request.headers["x-scopes"] ?? "").split(",")),
                }),
            }),
          ),
        ),
        { disableLogger: true },
      ),
    ),
    ({ dispose }) => Effect.promise(() => dispose()),
  );
  const post = (
    body: object,
    scopes = "settings:write,providers:manage",
    path: string = AI_ENDPOINTS.saveConnection.path,
  ) =>
    Effect.promise(async () => {
      const response = await handler(
        new Request(`http://rejects.test${path}`, {
          method: "POST",
          headers: { "x-scopes": scopes, "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
      return { status: response.status, body: await response.text() };
    });
  return { post, reached };
});

describe("AI connection routes", () => {
  it.effect("answers failures in the contract's shape and never repeats a key", () =>
    Effect.gen(function* () {
      const { post, reached } = yield* serve;

      for (const endpoint of [
        "saveConnection",
        "savePreset",
        "removePreset",
        "setUsedFor",
        "setBotModel",
      ] as const) {
        const path = AI_ENDPOINTS[endpoint].path;
        for (const scopes of ["orchestration:read,orchestration:operate", "settings:write"])
          assert.strictEqual((yield* post(save, scopes, path)).status, 403, path);
      }
      assert.lengthOf(reached, 0);

      const { name: _name, ...nameless } = save;
      const cases = [
        [nameless, 400, "invalid", "Something here is not valid. Check it and try again."],
        [{ ...save, name: "taken" }, 409, "name_taken", "There is already one called Workshop."],
        [
          { ...save, name: "stale" },
          409,
          "changed_elsewhere",
          "This was changed on another device. Look again, then save.",
        ],
        [{ ...save, name: "disk" }, 500, undefined, "Could not save the AI settings."],
      ] as const;
      for (const [body, status, code, message] of cases) {
        const answer = yield* post(body);
        assert.strictEqual(answer.status, status);
        assert.deepStrictEqual(JSON.parse(answer.body), {
          error: { ...(code === undefined ? {} : { code }), message },
        });
        assert.notInclude(answer.body, PLANTED_KEY);
      }
    }).pipe(Effect.scoped),
  );
});
