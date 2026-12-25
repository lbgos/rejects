import * as Schema from "effect/Schema";
import { AuthOrchestrationOperateScope } from "./auth.ts";

const TEXT_MAX = 16_000;
const ATTACHMENTS_MAX = 2;

const Id = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64));
const Sequence = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
);
// The hub counts characters, so an emoji is one here too.
const MessageText = Schema.String.check(
  Schema.isMaxLength(2 * TEXT_MAX),
  Schema.makeFilter((text) => Array.from(text).length <= TEXT_MAX || "Too long"),
);

const PrivateAttachment = Schema.Struct({
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
  mimeType: Schema.Literals(["image/png", "image/jpeg", "image/webp", "text/plain"]),
  /** Base64. */
  data: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(933_336)),
});
export type PrivateAttachment = typeof PrivateAttachment.Type;

const PrivateOpenAnswer = Schema.Struct({
  chatId: Id,
  connectionName: Schema.String,
  modelName: Schema.String,
  speakLocal: Schema.Boolean,
  pictures: Schema.Boolean,
});
export type PrivateOpenAnswer = typeof PrivateOpenAnswer.Type;

const PrivateSendRequest = Schema.Struct({
  chatId: Id,
  messageId: Id,
  text: MessageText,
  attachments: Schema.optionalKey(
    Schema.Array(PrivateAttachment).check(Schema.isMaxLength(ATTACHMENTS_MAX)),
  ),
}).check(
  Schema.makeFilter(
    ({ text, attachments }) =>
      text !== "" || (attachments ?? []).length > 0 || "Empty without an attachment",
  ),
);
export type PrivateSendRequest = typeof PrivateSendRequest.Type;

const PrivateEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("state"),
    turnId: Id,
    state: Schema.Literal("thinking"),
  }),
  Schema.Struct({ type: Schema.Literal("text"), turnId: Id, text: Schema.String }),
  Schema.Struct({ type: Schema.Literal("done"), turnId: Id }),
  Schema.Struct({
    type: Schema.Literal("failed"),
    turnId: Id,
    code: Schema.String,
    message: Schema.String,
  }),
]);
export type PrivateEvent = typeof PrivateEvent.Type;

const PrivateEventsRequest = Schema.Struct({ chatId: Id, after: Sequence });
export type PrivateEventsRequest = typeof PrivateEventsRequest.Type;

const PrivateEventsAnswer = Schema.Struct({
  events: Schema.Array(PrivateEvent),
  next: Sequence,
});
export type PrivateEventsAnswer = typeof PrivateEventsAnswer.Type;

const PrivateControlRequest = Schema.Struct({
  chatId: Id,
  action: Schema.Literals(["stop", "close"]),
});
export type PrivateControlRequest = typeof PrivateControlRequest.Type;

const Taken = Schema.Struct({ ok: Schema.Literal(true) });

/** What a Superlab hub calls for a private chat. Ids travel only in bodies, never in an address. */
export const PRIVATE_CHAT_ENDPOINTS = {
  open: {
    path: "/api/private/open",
    payload: Schema.Struct({}),
    success: PrivateOpenAnswer,
    scope: AuthOrchestrationOperateScope,
  },
  send: {
    path: "/api/private/send",
    payload: PrivateSendRequest,
    success: Taken,
    scope: AuthOrchestrationOperateScope,
  },
  events: {
    path: "/api/private/events",
    payload: PrivateEventsRequest,
    success: PrivateEventsAnswer,
    scope: AuthOrchestrationOperateScope,
  },
  control: {
    path: "/api/private/control",
    payload: PrivateControlRequest,
    success: Taken,
    scope: AuthOrchestrationOperateScope,
  },
} as const;
