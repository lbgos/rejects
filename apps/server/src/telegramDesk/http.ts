import { TELEGRAM_DESK_ENDPOINTS as ENDPOINTS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { BotSwitch } from "../bots/BotSwitch.ts";
import { route } from "../bots/http.ts";
import { NoteProposals } from "./NoteProposals.ts";
import { Replies } from "./Replies.ts";
import { TelegramDesk } from "./TelegramDesk.ts";

/**
 * Owner routes only. No MCP tool reaches a login, a binding, a move, a proposal decision or a
 * reply's send.
 */
export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const desk = yield* TelegramDesk;
    const proposals = yield* NoteProposals;
    const replies = yield* Replies;
    const botSwitch = yield* BotSwitch;
    const ok = Effect.map(() => ({}));
    return Layer.mergeAll(
      route(ENDPOINTS.state, () => desk.state),
      route(ENDPOINTS.api, (input) => desk.setApi(input).pipe(ok)),
      route(ENDPOINTS.loginStart, (input) => desk.loginStart(input)),
      route(ENDPOINTS.loginWait, (input) => desk.loginWait(input)),
      route(ENDPOINTS.loginCode, (input) => desk.loginCode(input).pipe(ok)),
      route(ENDPOINTS.loginPassword, (input) => desk.loginPassword(input).pipe(ok)),
      route(ENDPOINTS.loginConfirm, ({ loginId }) => desk.loginConfirm(loginId).pipe(ok)),
      route(ENDPOINTS.loginCancel, ({ loginId }) => desk.loginCancel(loginId)),
      route(ENDPOINTS.dialogs, (input) => desk.dialogs(input)),
      route(ENDPOINTS.chat, (input) => desk.setChat(input).pipe(ok)),
      route(ENDPOINTS.move, (input) => desk.move(input).pipe(ok)),
      route(ENDPOINTS.pause, (input) => desk.pause(input).pipe(ok)),
      route(ENDPOINTS.autopilot, (input) => desk.autopilot(input).pipe(ok)),
      route(ENDPOINTS.disconnect, ({ accountKey }) => desk.disconnect(accountKey)),
      route(ENDPOINTS.proposals, ({ threadId }) => proposals.list(threadId)),
      route(ENDPOINTS.acceptProposal, ({ id, text }) => proposals.accept(id, text).pipe(ok)),
      route(ENDPOINTS.rejectProposal, ({ id }) => proposals.reject(id).pipe(ok)),
      route(ENDPOINTS.replies, ({ threadId }) => replies.list(threadId)),
      route(ENDPOINTS.decideReply, (input) =>
        input.action === "send" ? botSwitch.hold(replies.decide(input)) : replies.decide(input),
      ),
    );
  }),
);
