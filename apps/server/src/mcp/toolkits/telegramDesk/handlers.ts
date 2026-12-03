import type { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { DeskTools } from "../../../telegramDesk/DeskTools.ts";
import * as Invocation from "../../McpInvocationContext.ts";
import * as Access from "../../McpToolAccess.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import { TelegramDeskToolkit } from "./tools.ts";

const withDesk = Effect.fn("TelegramDeskTools.call")(function* <A>(
  use: (
    desk: DeskTools["Service"],
    scope: Invocation.McpInvocationScope,
  ) => Effect.Effect<A, OrchestratorMcpFailure>,
  seal = false,
) {
  const scope = yield* Invocation.McpInvocationContext;
  // The seal lands before any text is returned, so the run is sealed even if the read fails.
  if (seal) yield* (yield* OrchestratorMcpService.OrchestratorMcpService).sealRun(scope);
  return yield* use(yield* DeskTools, scope);
});

export const layer = Access.toLayer(TelegramDeskToolkit, {
  tg_chats: Access.readsAsCaller(() => withDesk((desk, scope) => desk.chats(scope), true)),
  tg_read: Access.readsAsCaller((input) =>
    withDesk((desk, scope) => desk.read(scope, input), true),
  ),
  tg_draft: Access.actsAsCaller((input) => withDesk((desk, scope) => desk.draft(scope, input))),
  record_add: Access.actsAsCaller((input) =>
    withDesk((desk, scope) => desk.addRecord(scope, input)),
  ),
  record_list: Access.readsAsCaller((input) =>
    withDesk((desk, scope) => desk.listRecords(scope, input), true),
  ),
});
