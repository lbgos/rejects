import { TELEGRAM_DESK_ENDPOINTS as ENDPOINTS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { route } from "../bots/http.ts";
import { TelegramDesk } from "./TelegramDesk.ts";

/** Owner routes only. No MCP tool reaches a login, a binding or a move. */
export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const desk = yield* TelegramDesk;
    const ok = Effect.map(() => ({}));
    return Layer.mergeAll(
      route(ENDPOINTS.state, () => desk.state),
      route(ENDPOINTS.api, (input) => desk.setApi(input).pipe(ok)),
      route(ENDPOINTS.loginStart, (input) => desk.loginStart(input)),
      route(ENDPOINTS.loginWait, (input) => desk.loginWait(input)),
      route(ENDPOINTS.loginCode, (input) => desk.loginCode(input).pipe(ok)),
      route(ENDPOINTS.loginPassword, (input) => desk.loginPassword(input).pipe(ok)),
      route(ENDPOINTS.loginConfirm, ({ loginId }) => desk.loginConfirm(loginId).pipe(ok)),
      route(ENDPOINTS.loginCancel, ({ loginId }) => desk.loginCancel(loginId).pipe(ok)),
      route(ENDPOINTS.dialogs, (input) => desk.dialogs(input)),
      route(ENDPOINTS.chat, (input) => desk.setChat(input).pipe(ok)),
      route(ENDPOINTS.move, (input) => desk.move(input).pipe(ok)),
      route(ENDPOINTS.pause, (input) => desk.pause(input).pipe(ok)),
      route(ENDPOINTS.disconnect, ({ accountKey }) => desk.disconnect(accountKey).pipe(ok)),
    );
  }),
);
