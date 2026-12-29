import {
  AuthEnvironmentScopes,
  AuthSessionId,
  BotRecord,
  BOTS_ENDPOINTS,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import { describe, expect, it } from "vite-plus/test";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as WebPush from "../push/WebPush.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as BotBridge from "./BotBridge.ts";
import * as BotComputer from "./BotComputer.ts";
import * as BotDreams from "./BotDreams.ts";
import * as BotMemoryStore from "./BotMemoryStore.ts";
import * as BotNotifications from "./BotNotifications.ts";
import * as BotRecordings from "./BotRecordings.ts";
import * as BotSandbox from "./BotSandbox.ts";
import * as BotService from "./BotService.ts";
import * as BotSetup from "./BotSetup.ts";
import * as BotSigns from "./BotSigns.ts";
import * as BotStore from "./BotStore.ts";
import { BotsOffError, BotSwitch } from "./BotSwitch.ts";
import { layer, route, routeWithScopes, setupRoute } from "./http.ts";
import * as StuckControls from "./StuckControls.ts";

const record = Schema.decodeSync(BotRecord)({
  name: "Homelab",
  persona: "Watch the homelab.",
  modelSelection: { instanceId: "opencode", model: "opencode-go/deepseek-v4.1-flash" },
  dailyTokenCap: 1000,
  threadId: "bot-1",
  projectId: "project-1",
  createdAt: "2026-11-09T00:00:00.000Z",
  unread: false,
  lastNotification: null,
  notifiedAt: null,
});

const decodeScopes = Schema.decodeUnknownSync(AuthEnvironmentScopes);

const layerAuth = Layer.mock(EnvironmentAuth.EnvironmentAuth)({
  authenticateHttpRequest: (request) =>
    Effect.succeed({
      sessionId: AuthSessionId.make("session-1"),
      subject: "test",
      method: "bearer-access-token",
      scopes: decodeScopes((request.headers["x-scopes"] ?? "").split(",").filter(Boolean)),
    }),
});

const request = (path: string, scopes: string, body: object) =>
  new Request(`http://rejects.test${path}`, {
    method: "POST",
    headers: { "x-scopes": scopes, "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const serve = () => {
  const calls: Array<{
    readonly route: string;
    readonly payload: object;
    readonly extra?: ReadonlyArray<unknown>;
  }> = [];
  const routes = Layer.mergeAll(
    route(BOTS_ENDPOINTS.setLocalNetwork, (payload) => {
      calls.push({ route: "setLocalNetwork", payload });
      return Effect.succeed(record);
    }),
    route(BOTS_ENDPOINTS.update, (payload, ...extra: ReadonlyArray<unknown>) => {
      calls.push({ route: "update", payload, extra });
      return Effect.succeed(record);
    }),
    routeWithScopes(BOTS_ENDPOINTS.list, (payload, scopes) => {
      calls.push({ route: "list", payload: { ...payload, scopes } });
      return Effect.succeed([]);
    }),
  ).pipe(Layer.provideMerge(layerAuth));
  const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
  const post = (path: string, scopes: string, body: object) => handler(request(path, scopes, body));
  return { calls, post, [Symbol.asyncDispose]: dispose };
};

describe("First run", () => {
  it("a choice of model needs both scopes of a preset; the older form keeps the operate one", async () => {
    const calls: Array<string> = [];
    const { handler, dispose } = HttpRouter.toWebHandler(
      setupRoute({
        setup: () => Effect.sync(() => (calls.push("setup"), record)),
        setupWithChoice: () =>
          Effect.sync(() => (calls.push("choice"), { threadId: record.threadId, created: true })),
      } as never).pipe(Layer.provideMerge(layerAuth)),
      { disableLogger: true },
    );
    const older = { language: "en", experience: "new" };
    const chosen = { ...older, choice: { connectionId: "anthropic-key", family: "opus" } };
    const post = async (scopes: string, body: object) => {
      const response = await handler(request(BOTS_ENDPOINTS.setup.path, scopes, body));
      return [response.status, await response.json()] as const;
    };

    for (const lacking of ["orchestration:operate", "settings:write", "providers:manage"])
      expect((await post(lacking, chosen))[0]).toBe(403);
    const both = "settings:write,providers:manage";
    expect((await post(both, older))[0]).toBe(403);
    // Too long to be read, so it is no choice and no setup either.
    expect(
      (await post(`${both},orchestration:operate`, { ...chosen, pad: "x".repeat(20_000) }))[0],
    ).toBe(400);
    expect(calls).toEqual([]);
    expect(await post(both, { ...chosen, language: "xx" })).toEqual([
      400,
      {
        error: {
          code: "invalid",
          message: "Something here is not valid. Check it and try again.",
        },
      },
    ]);
    expect(await post(both, chosen)).toEqual([200, { threadId: record.threadId, created: true }]);
    expect((await post("orchestration:operate", older))[1]).toMatchObject({ name: "Homelab" });
    expect(calls).toEqual(["choice", "setup"]);
    await dispose();
  });

  it("reads no body of a caller without a session", async () => {
    const refuses = Layer.mock(EnvironmentAuth.EnvironmentAuth)({
      authenticateHttpRequest: () =>
        Effect.fail(new EnvironmentAuth.ServerAuthMissingCredentialError({})),
    });
    const { handler, dispose } = HttpRouter.toWebHandler(
      setupRoute({} as never).pipe(Layer.provideMerge(refuses)),
      { disableLogger: true },
    );
    const sent = request(BOTS_ENDPOINTS.setup.path, "", { language: "en", experience: "new" });
    expect((await handler(sent)).status).toBe(401);
    expect(sent.bodyUsed).toBe(false);
    await dispose();
  });
});

describe("Local network access", () => {
  it("only a session with the settings scope sets it; a bot edit cannot carry it", async () => {
    await using server = serve();
    const grant = { threadId: "bot-1", localNetwork: ["192.168.1.27:22"] };

    const operate = await server.post(
      BOTS_ENDPOINTS.setLocalNetwork.path,
      "orchestration:operate",
      grant,
    );
    expect(operate.status).toBe(403);
    expect(server.calls).toEqual([]);

    const update = await server.post(BOTS_ENDPOINTS.update.path, "orchestration:operate", {
      ...grant,
      name: "Homelab",
      persona: "Watch the homelab.",
      dailyTokenCap: 1000,
    });
    expect(update.status).toBe(200);
    expect(server.calls.map(({ payload }) => "localNetwork" in payload)).toEqual([false]);

    for (const entry of ["192.168.1.27", "010.0.0.1:22", "10.0.0.5/24:22", "8.8.8.8:53"]) {
      const invalid = await server.post(BOTS_ENDPOINTS.setLocalNetwork.path, "settings:write", {
        threadId: "bot-1",
        localNetwork: [entry],
      });
      expect(invalid.status, entry).toBe(400);
    }

    const owner = await server.post(BOTS_ENDPOINTS.setLocalNetwork.path, "settings:write", grant);
    expect(owner.status).toBe(200);
    expect(server.calls.at(-1)).toEqual({ route: "setLocalNetwork", payload: grant });
  });
});

describe("Bots off", () => {
  it("answers bots_off with its code and leaves a proposal pending", async () => {
    const calls: string[] = [];
    const routes = layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(WebPush.WebPush)({}),
          Layer.mock(BotService.BotService)({}),
          Layer.mock(BotSigns.BotSigns)({ describe: Effect.succeed }),
          Layer.mock(BotSetup.BotSetup)({
            approve: () => Effect.sync(() => void calls.push("approve")),
            release: () => Effect.sync(() => void calls.push("release")),
          }),
          Layer.mock(BotStore.BotStore)({}),
          Layer.mock(BotMemoryStore.BotMemoryStore)({}),
          Layer.mock(BotDreams.BotDreams)({ runNow: Effect.fail(new BotsOffError()) }),
          Layer.mock(BotComputer.BotComputer)({}),
          Layer.mock(BotRecordings.BotRecordings)({}),
          Layer.mock(BotNotifications.BotNotifications)({}),
          Layer.mock(BotBridge.BotBridge)({}),
          Layer.mock(StuckControls.StuckControls)({}),
          Layer.mock(BotSandbox.BotSandbox)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          Layer.succeed(BotSwitch, {
            ...BotSwitch.defaultValue(),
            hold: () => Effect.fail(new BotsOffError()),
          }),
        ),
      ),
      Layer.provideMerge(layerAuth),
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-bots-http-" })),
      Layer.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)),
    );
    const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
    await using _server = { [Symbol.asyncDispose]: dispose };

    const proposal = { proposalId: "proposal-1", nonce: "nonce", messageId: "create" };
    for (const [endpoint, body] of [
      [BOTS_ENDPOINTS.dreamNow, {}],
      [BOTS_ENDPOINTS.approveProposal, proposal],
    ] as const) {
      const response = await handler(request(endpoint.path, "orchestration:operate", body));
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({
        error: { code: "bots_off", message: "Bots are off." },
      });
    }
    const released = await handler(
      request(BOTS_ENDPOINTS.releaseProposal.path, "orchestration:operate", proposal),
    );
    expect(released.status).toBe(200);
    expect(calls).toEqual(["release"]);
  });
});

describe("Bots list", () => {
  // The list seeds the user's time zone only for a caller that may set preferences.
  it("hands the caller's scopes only to a route that asks for them", async () => {
    await using server = serve();
    for (const scopes of ["orchestration:read", "orchestration:read,orchestration:operate"]) {
      const response = await server.post(BOTS_ENDPOINTS.list.path, scopes, {
        timeZone: "Europe/Kyiv",
      });
      expect(response.status).toBe(200);
    }
    expect(server.calls).toEqual([
      { route: "list", payload: { timeZone: "Europe/Kyiv", scopes: ["orchestration:read"] } },
      {
        route: "list",
        payload: {
          timeZone: "Europe/Kyiv",
          scopes: ["orchestration:read", "orchestration:operate"],
        },
      },
    ]);

    // A point-free service method must not get the scopes in an optional parameter.
    const update = await server.post(BOTS_ENDPOINTS.update.path, "orchestration:operate", {
      threadId: "bot-1",
      name: "Homelab",
      persona: "Watch the homelab.",
      modelSelection: { instanceId: "opencode", model: "opencode-go/deepseek-v4.1-flash" },
      dailyTokenCap: 1000,
    });
    expect(update.status).toBe(200);
    expect(server.calls.at(-1)).toMatchObject({ route: "update", extra: [] });
  });
});
