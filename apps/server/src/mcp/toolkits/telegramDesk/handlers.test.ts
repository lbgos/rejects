import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  OrchestratorMcpFailure,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import { DeskTools } from "../../../telegramDesk/DeskTools.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import * as TelegramDeskHandlers from "./handlers.ts";
import { TelegramDeskToolkit } from "./tools.ts";

const threadId = ThreadId.make("thread:kindergarten");

it.effect("every tool that returns other people's text seals the run first, even on failure", () =>
  Effect.gen(function* () {
    const seals = yield* Ref.make<ReadonlyArray<string>>([]);
    const dependencies = Layer.mergeAll(
      Layer.succeed(McpInvocationContext.McpInvocationContext, {
        environmentId: EnvironmentId.make("environment:desk"),
        requestNamespace: "provider:desk",
        thread: {
          threadId,
          providerSessionId: "provider:desk",
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        },
        client: undefined,
        capabilities: new Set(["orchestration" as const]),
        issuedAt: 0,
      }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
      }),
      Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({
        sealRun: (scope) =>
          Ref.update(seals, (all) => [...all, scope.thread?.threadId ?? "client"]),
      }),
      Layer.mock(DeskTools)({
        chats: () => Effect.succeed("[]"),
        read: () =>
          Effect.fail(
            new OrchestratorMcpFailure({ code: "invalid_request", message: "Not bound." }),
          ),
        addRecord: () => Effect.succeed("saved"),
        draft: () => Effect.succeed("card"),
        listRecords: () => Effect.succeed("[]"),
      }),
    );
    yield* Effect.gen(function* () {
      const toolkit = yield* TelegramDeskToolkit;
      const sealedAfter = <Name extends keyof typeof toolkit.tools>(
        name: Name,
        params: Parameters<typeof toolkit.handle<Name>>[1],
      ) =>
        Ref.set(seals, []).pipe(
          Effect.andThen(
            toolkit.handle(name, params).pipe(Stream.unwrap, Stream.runDrain, Effect.ignore),
          ),
          Effect.andThen(Ref.get(seals)),
          Effect.map((all) => all.length > 0),
        );

      expect(yield* sealedAfter("tg_chats", {})).toBe(true);
      expect(yield* sealedAfter("tg_read", { chatId: -100 })).toBe(true);
      expect(yield* sealedAfter("record_list", {})).toBe(true);
      expect(yield* sealedAfter("tg_draft", { chatId: -100, text: "Так" })).toBe(false);
      expect(
        yield* sealedAfter("record_add", { day: "2026-11-12", subject: "Марічка", kind: "absent" }),
      ).toBe(false);
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(TelegramDeskHandlers.layer).pipe(
          Layer.provideMerge(dependencies),
        ),
      ),
    );
  }),
);
