import { assert, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as BotComputer from "../../../bots/BotComputer.ts";
import * as BotFiles from "../../../bots/BotFiles.ts";
import * as BotRecordings from "../../../bots/BotRecordings.ts";
import * as Accounts from "../../../connections/Accounts.ts";
import * as BotSecrets from "../../../secrets/BotSecrets.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as ComputerHandlers from "./handlers.ts";
import { ComputerBrowserToolkit } from "./tools.ts";

const BOT = ThreadId.make("bot-clerk");
const WAKE = ThreadId.make("bot-wake:1");
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment-1"),
  requestNamespace: "provider-session-1",
  botThreadId: BOT,
  thread: {
    threadId: WAKE,
    providerSessionId: "provider-session-1",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(),
  issuedAt: 1,
};

it.effect.each([
  { page: "Booking form", share: true, sent: true },
  { page: "Booking form", share: false, sent: false },
  { page: "Your password is hunter2222", share: true, sent: false },
])('a screenshot of "$page" with share $share reaches the user: $sent', (row) => {
  const shared: Array<unknown> = [];
  const dependencies = Layer.mergeAll(
    Layer.mock(BotComputer.BotComputer)({
      browse: () =>
        Effect.succeed({
          result: {
            url: "https://forms.test/",
            title: "Form",
            screenshot: {
              mimeType: "image/png",
              data: PNG.toString("base64"),
              width: 1,
              height: 1,
            },
          },
          ...(row.share ? { text: row.page } : {}),
        }),
    }),
    Layer.mock(BotFiles.BotFiles)({
      shareScreenshot: (bot, turn, input) =>
        Effect.sync(() => {
          shared.push([bot, turn, input.caption, Buffer.from(input.png).equals(PNG)]);
          return "The user has it.";
        }),
    }),
    Layer.mock(Accounts.Accounts)({}),
    Layer.mock(BotSecrets.BotSecrets)({
      redactor: () => Effect.succeed((text: string) => text.replace("hunter2222", "[secret]")),
    }),
    Layer.mock(BotRecordings.BotRecordings)({}),
    McpToolAccessTestkit.liveThreadsLayer,
  );
  return Effect.gen(function* () {
    const toolkit = yield* ComputerBrowserToolkit;
    const answer = yield* toolkit
      .handle("computer_browser", { action: "screenshot", share: row.share, text: "The form" })
      .pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map(([last]) => JSON.stringify(last?.result)),
        Effect.catch((error) => Effect.succeed(error.message)),
      );
    assert.deepEqual(shared, row.sent ? [[BOT, WAKE, "The form", true]] : []);
    assert.include(
      answer,
      row.sent ? "The user has it." : row.share ? "was not sent" : "only you see it",
    );
  }).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(ComputerHandlers.layerBrowser).pipe(
        Layer.provideMerge(dependencies),
      ),
    ),
  );
});
