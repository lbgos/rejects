/** What crosses the vault socket for Telegram accounts, shared by the vault and the server. */
import { TgAccount, TgChatId, TgChatKind, TgMode, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** `owner` wrote it from this account or another of the owner's; `desk` is the vault's own send (PR 4). */
export const TgSender = Schema.Literals(["owner", "desk", "them"]);
export type TgSender = typeof TgSender.Type;

export const TgMessageRow = Schema.Struct({
  chatId: TgChatId,
  messageId: Schema.Int,
  at: Schema.String,
  from: TgSender,
  senderId: Schema.Int,
  senderName: Schema.String,
  text: Schema.String,
  media: Schema.NullOr(Schema.String),
  replyTo: Schema.NullOr(Schema.Int),
  mentioned: Schema.Boolean,
  edited: Schema.Boolean,
  /** Absent from a vault older than the learning pass. */
  forwarded: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
});
export type TgMessageRow = typeof TgMessageRow.Type;

export const TgEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("message"),
    seq: Schema.Int,
    accountKey: Schema.String,
    ...TgMessageRow.fields,
  }),
  /** Private chats and basic groups report deletes by message id alone: `chatId` is null then. */
  Schema.Struct({
    type: Schema.Literal("deleted"),
    seq: Schema.Int,
    accountKey: Schema.String,
    chatId: Schema.NullOr(TgChatId),
    messageIds: Schema.Array(Schema.Int),
  }),
  Schema.Struct({
    type: Schema.Literal("account"),
    seq: Schema.Int,
    accountKey: Schema.String,
    status: TgAccount.fields.status,
    error: Schema.NullOr(Schema.String),
  }),
]);
export type TgEvent = typeof TgEvent.Type;

/** `stream` changes when the vault restarts and its buffer is gone. */
export const TgWaitResult = Schema.Struct({
  stream: Schema.String,
  next: Schema.Int,
  events: Schema.Array(TgEvent),
});
export type TgWaitResult = typeof TgWaitResult.Type;

/** A page of history, newest first, or oldest first after `minId`. `retryAfter` is in seconds. */
export const TgHistoryPage = Schema.Struct({
  messages: Schema.Array(TgMessageRow),
  retryAfter: Schema.NullOr(Schema.Int),
});
export type TgHistoryPage = typeof TgHistoryPage.Type;

export const TgVaultChat = Schema.Struct({
  accountKey: Schema.String,
  chatId: TgChatId,
  kind: TgChatKind,
  title: Schema.String,
  mode: TgMode,
  botThreadId: ThreadId,
});
export type TgVaultChat = typeof TgVaultChat.Type;

export const TgVaultState = Schema.Struct({
  apiSetAt: Schema.NullOr(Schema.String),
  accounts: Schema.Array(TgAccount),
  chats: Schema.Array(TgVaultChat),
});
export type TgVaultState = typeof TgVaultState.Type;

export const TgVaultDialog = Schema.Struct({
  chatId: TgChatId,
  kind: TgChatKind,
  title: Schema.String,
  members: Schema.NullOr(Schema.Int),
  lastAt: Schema.NullOr(Schema.String),
  mode: TgMode,
  botThreadId: Schema.NullOr(ThreadId),
  /** Absent from a vault older than reply drafts. */
  drafts: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
});
export type TgVaultDialog = typeof TgVaultDialog.Type;

/** A send went out (`messageId`), or must wait `retryAfter` seconds; `peerFlood` started a day's block. */
export const TgSendResult = Schema.Struct({
  messageId: Schema.NullOr(Schema.Int),
  retryAfter: Schema.NullOr(Schema.Int),
  peerFlood: Schema.Boolean,
  /**
   * `answered`: the owner or the desk already wrote in the chat after `replyTo`, so nothing went
   * out. `unconfirmed`: Telegram failed the send, which may still have landed. `delivered`: an
   * earlier attempt with other words had landed and this text did not go out.
   */
  outcome: Schema.NullOr(Schema.Literals(["answered", "unconfirmed", "delivered"])).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /** With `delivered`: the words that went out, when the chat's history still shows them. */
  delivered: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /**
   * With `retryAfter`: a short wait worth sitting out, the 5 s or 20 s spacing or the account still
   * connecting after a start; not a day cap or Telegram's own limit.
   */
  brief: Schema.optionalKey(Schema.Boolean),
  /** `brief` as a vault from before the rename sends it; read until every vault has restarted. */
  gap: Schema.optionalKey(Schema.Boolean),
});
export type TgSendResult = typeof TgSendResult.Type;
