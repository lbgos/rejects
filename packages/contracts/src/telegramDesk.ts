import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "./auth.ts";
import { EndUnknown, ThreadId } from "./baseSchemas.ts";

/**
 * Telegram accounts the vault holds through MTProto. `observe` only reads, whatever a chat's mode
 * says; `desk` may later draft and send. The role is fixed when the account logs in.
 */
export const TgRole = Schema.Literals(["observe", "desk"]);
export type TgRole = typeof TgRole.Type;
export const TgMode = Schema.Literals(["off", "read", "draft", "auto"]);
export type TgMode = typeof TgMode.Type;
export const TgChatKind = Schema.Literals(["dm", "group", "channel"]);
export type TgChatKind = typeof TgChatKind.Type;
/** An account exists from Confirm on; before that the login holds its session and reads nothing. */
export const TgAccountStatus = Schema.Literals(["connected", "error"]);
export type TgAccountStatus = typeof TgAccountStatus.Type;
export const TgLoginMethod = Schema.Literals(["qr", "phone"]);
export type TgLoginMethod = typeof TgLoginMethod.Type;

/** A marked Telegram chat id: users positive, basic groups negative, channels below -10^12. */
export const TgChatId = Schema.Int;
export const TgPhone = Schema.String.check(Schema.isPattern(/^\+?\d{5,15}$/));
export const TgCode = Schema.String.check(Schema.isPattern(/^\d{4,8}$/));
export const TgPassword = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256));
export const TgApiHash = Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/));

/**
 * Autopilot on a desk account: its Auto chats answer routine messages on their own until `until`,
 * then go back to Draft. `holding` is the owner's own reply for a parent kept waiting on a card,
 * sent `fallbackMinutes` after it opened; "" sends nothing.
 */
export const TG_HOLDING_MAX_LENGTH = 500;
export const TgAutopilot = Schema.Struct({
  until: Schema.NullOr(Schema.String),
  paused: Schema.Boolean,
  holding: Schema.String,
  fallbackMinutes: Schema.Int,
});
export type TgAutopilot = typeof TgAutopilot.Type;

export const TgAccount = Schema.Struct({
  key: Schema.String,
  role: TgRole,
  userId: Schema.Int,
  name: Schema.String,
  username: Schema.NullOr(Schema.String),
  phoneTail: Schema.NullOr(Schema.String),
  status: TgAccountStatus,
  error: Schema.NullOr(Schema.String),
  paused: Schema.Boolean,
  connectedAt: Schema.NullOr(Schema.String),
  botThreadId: ThreadId,
  /** Desk accounts only; absent from a vault older than autopilot. */
  autopilot: Schema.NullOr(TgAutopilot).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
});
export type TgAccount = typeof TgAccount.Type;

/** A chat bound to a bot, with what the server has stored from it. */
export const TgChat = Schema.Struct({
  accountKey: Schema.String,
  chatId: TgChatId,
  kind: TgChatKind,
  title: Schema.String,
  mode: TgMode,
  botThreadId: ThreadId,
  stored: Schema.Int,
  oldestAt: Schema.NullOr(Schema.String),
  syncedAt: Schema.NullOr(Schema.String),
  backfill: Schema.Literals(["running", "done"]),
});
export type TgChat = typeof TgChat.Type;

/** A picker row. `known` is true when the account's bot already holds this chat id. */
export const TgDialog = Schema.Struct({
  chatId: TgChatId,
  kind: TgChatKind,
  title: Schema.String,
  members: Schema.NullOr(Schema.Int),
  lastAt: Schema.NullOr(Schema.String),
  mode: TgMode,
  botThreadId: Schema.NullOr(ThreadId),
  known: Schema.Boolean,
  /** A desk account may draft replies here: not a channel, forum or gigagroup. */
  drafts: Schema.Boolean,
});
export type TgDialog = typeof TgDialog.Type;

/**
 * True when Telegram did not take a logout, so the session may stay in the owner's Devices list.
 * Absent means false: the server and the vault deploy separately.
 */
const DeviceLeft = Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false)));

export const TgLoginStep = Schema.Union([
  Schema.Struct({ step: Schema.Literal("starting") }),
  /** `url` is a tg://login link to show as a QR code; Telegram replaces it before `expiresAt`. */
  Schema.Struct({ step: Schema.Literal("qr"), url: Schema.String, expiresAt: Schema.String }),
  Schema.Struct({
    step: Schema.Literal("code"),
    via: Schema.Literals(["app", "sms", "other"]),
    length: Schema.Int,
    wrong: Schema.Boolean,
  }),
  Schema.Struct({ step: Schema.Literal("password"), wrong: Schema.Boolean }),
  Schema.Struct({
    step: Schema.Literal("confirm"),
    name: Schema.String,
    username: Schema.NullOr(Schema.String),
    phoneTail: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({
    step: Schema.Literal("done"),
    accountKey: Schema.String,
    deviceLeft: DeviceLeft,
  }),
  Schema.Struct({
    step: Schema.Literal("failed"),
    message: Schema.String,
    deviceLeft: DeviceLeft,
  }),
]);
export type TgLoginStep = typeof TgLoginStep.Type;

/** `seq` grows with every step, so a wait with `after` set to it returns only a newer one. */
export const TgLoginWait = Schema.Struct({ seq: Schema.Int, step: TgLoginStep });
export type TgLoginWait = typeof TgLoginWait.Type;

export const TgDeskState = Schema.Struct({
  available: Schema.Boolean,
  apiSetAt: Schema.NullOr(Schema.String),
  accounts: Schema.Array(TgAccount),
  chats: Schema.Array(TgChat),
});
export type TgDeskState = typeof TgDeskState.Type;

export const TgSessionEnd = Schema.Struct({ deviceLeft: DeviceLeft });
export type TgSessionEnd = typeof TgSessionEnd.Type;

/**
 * What the nightly pass learned from how the owner answers in bound chats. A proposal becomes a
 * memory note only when the owner accepts it; the style note is pinned.
 */
export const NoteProposalKind = Schema.Literals(["style", "sop", "context"]);
export type NoteProposalKind = typeof NoteProposalKind.Type;
const NOTE_PROPOSAL_MAX_LENGTH = 500;
export const NoteProposal = Schema.Struct({
  id: Schema.String,
  kind: NoteProposalKind,
  text: Schema.String,
  /** What the parent asked, in the model's words; "" for style. */
  question: Schema.String,
  chatId: TgChatId,
  chatTitle: Schema.String,
  messageId: Schema.Int,
  /** The owner's own words the proposal rests on. */
  quote: Schema.String,
  at: Schema.String,
});
export type NoteProposal = typeof NoteProposal.Type;

/**
 * A reply the bot drafted for a parent, waiting for the owner. Only the owner's Send makes the
 * vault send it, as the text shown or as she edited it; a chat has at most one pending reply.
 */
export const TgReplyStatus = Schema.Literals([
  "pending",
  "sending",
  "sent",
  "skipped",
  "superseded",
  "lapsed",
  "failed",
]);
export type TgReplyStatus = typeof TgReplyStatus.Type;
/**
 * Why autopilot left a reply to the owner: no draft, a topic it never answers, no note behind it,
 * a link, phone or amount, a first-time parent, her own recent answer, the chat's daily cap, an
 * old message, the System One veto, the check not answering, or the vault's refusal.
 */
export const TgHeldReason = Schema.Literals([
  "no_draft",
  "topic",
  "basis",
  "contact",
  "first",
  "cooldown",
  "chat_cap",
  "old",
  "veto",
  "offline",
  "limit",
]);
export type TgHeldReason = typeof TgHeldReason.Type;
export const TG_REPLY_MAX_LENGTH = 4_096;
export const TgReply = Schema.Struct({
  id: Schema.String,
  chatId: TgChatId,
  chatTitle: Schema.String,
  /** The parent's messages the reply answers, at most 300 characters. */
  excerpt: Schema.String,
  /** The model's draft; "" when no draft passed the checks and the owner writes it. */
  draft: Schema.String,
  /** Why the bot drafted this, for the owner. */
  why: Schema.String,
  status: TgReplyStatus,
  /** Changes when the owner rewrites the draft in Telegram; a send with an older one is refused. */
  version: Schema.String,
  /** What went out, or is going out. */
  sentText: Schema.NullOr(Schema.String),
  edited: Schema.Boolean,
  /** Why the last send did not go out: a ceiling, Telegram's wait or a refusal. */
  error: Schema.NullOr(Schema.String),
  endUnknown: EndUnknown,
  /** A ceiling or Telegram's wait: Send works again after this time. */
  retryAt: Schema.NullOr(Schema.String),
  /** In an Auto chat: why autopilot left it to the owner. */
  held: Schema.NullOr(TgHeldReason),
  /** Autopilot sent it. */
  auto: Schema.Boolean,
  /** When the owner's holding reply went to the parent for it. */
  holdingAt: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
});
export type TgReply = typeof TgReply.Type;

export const RecordKind = Schema.Literals(["absent", "late", "present"]);
export type RecordKind = typeof RecordKind.Type;

const Ok = Schema.Struct({});
const LoginId = Schema.Struct({ loginId: Schema.String });

export const TELEGRAM_DESK_ENDPOINTS = {
  state: {
    path: "/api/connections/tg/state",
    payload: Schema.Struct({}),
    success: TgDeskState,
    scope: AuthOrchestrationReadScope,
  },
  /** The my.telegram.org app pair. Both values go to the vault and never come back. */
  api: {
    path: "/api/connections/tg/api",
    payload: Schema.Struct({
      apiId: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2_147_483_647 })),
      apiHash: TgApiHash,
    }),
    success: Ok,
    scope: AuthOrchestrationOperateScope,
  },
  loginStart: {
    path: "/api/connections/tg/login/start",
    payload: Schema.Struct({
      role: TgRole,
      botThreadId: ThreadId,
      method: TgLoginMethod,
      phone: Schema.optional(TgPhone),
    }),
    success: LoginId,
    scope: AuthOrchestrationOperateScope,
  },
  loginWait: {
    path: "/api/connections/tg/login/wait",
    payload: Schema.Struct({ loginId: Schema.String, after: Schema.Int }),
    success: TgLoginWait,
    scope: AuthOrchestrationOperateScope,
  },
  loginCode: {
    path: "/api/connections/tg/login/code",
    payload: Schema.Struct({ loginId: Schema.String, code: TgCode }),
    success: Ok,
    scope: AuthOrchestrationOperateScope,
  },
  loginPassword: {
    path: "/api/connections/tg/login/password",
    payload: Schema.Struct({ loginId: Schema.String, password: TgPassword }),
    success: Ok,
    scope: AuthOrchestrationOperateScope,
  },
  loginConfirm: {
    path: "/api/connections/tg/login/confirm",
    payload: LoginId,
    success: Ok,
    scope: AuthOrchestrationOperateScope,
  },
  loginCancel: {
    path: "/api/connections/tg/login/cancel",
    payload: LoginId,
    success: TgSessionEnd,
    scope: AuthOrchestrationOperateScope,
  },
  /** People stay out unless asked for, so opening a personal account lists no private chats. */
  dialogs: {
    path: "/api/connections/tg/dialogs",
    payload: Schema.Struct({ accountKey: Schema.String, people: Schema.Boolean }),
    success: Schema.Array(TgDialog),
    scope: AuthOrchestrationOperateScope,
  },
  chat: {
    path: "/api/connections/tg/chat",
    payload: Schema.Struct({
      accountKey: Schema.String,
      chatId: TgChatId,
      mode: TgMode,
      botThreadId: ThreadId,
    }),
    success: Ok,
    scope: AuthOrchestrationOperateScope,
  },
  move: {
    path: "/api/connections/tg/move",
    payload: Schema.Struct({
      from: Schema.String,
      to: Schema.String,
      chatIds: Schema.Array(TgChatId).check(Schema.isMinLength(1), Schema.isMaxLength(500)),
    }),
    success: Ok,
    scope: AuthOrchestrationOperateScope,
  },
  /**
   * `until` null ends autopilot now; its chats go back to Draft. Without `until` only `paused`
   * changes, and an autopilot that has ended stays ended.
   */
  autopilot: {
    path: "/api/connections/tg/autopilot",
    payload: Schema.Struct({
      accountKey: Schema.String,
      until: Schema.optional(Schema.NullOr(Schema.String)),
      paused: Schema.Boolean,
      holding: Schema.optional(Schema.String.check(Schema.isMaxLength(TG_HOLDING_MAX_LENGTH))),
      fallbackMinutes: Schema.optional(
        Schema.Int.check(Schema.isBetween({ minimum: 30, maximum: 1_440 })),
      ),
    }),
    success: Ok,
    scope: AuthOrchestrationOperateScope,
  },
  pause: {
    path: "/api/connections/tg/pause",
    payload: Schema.Struct({ accountKey: Schema.String, paused: Schema.Boolean }),
    success: Ok,
    scope: AuthOrchestrationOperateScope,
  },
  disconnect: {
    path: "/api/connections/tg/disconnect",
    payload: Schema.Struct({ accountKey: Schema.String }),
    success: TgSessionEnd,
    scope: AuthOrchestrationOperateScope,
  },
  proposals: {
    path: "/api/connections/tg/proposals",
    payload: Schema.Struct({ threadId: ThreadId }),
    success: Schema.Array(NoteProposal),
    scope: AuthOrchestrationReadScope,
  },
  /** `text` replaces the proposal's text when the owner edited it first. */
  acceptProposal: {
    path: "/api/connections/tg/proposals/accept",
    payload: Schema.Struct({
      id: Schema.String,
      text: Schema.optional(
        Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(NOTE_PROPOSAL_MAX_LENGTH)),
      ),
    }),
    success: Ok,
    scope: AuthOrchestrationOperateScope,
  },
  rejectProposal: {
    path: "/api/connections/tg/proposals/reject",
    payload: Schema.Struct({ id: Schema.String }),
    success: Ok,
    scope: AuthOrchestrationOperateScope,
  },
  /** Pending replies first, then the last day's decided ones. */
  replies: {
    path: "/api/connections/tg/replies",
    payload: Schema.Struct({ threadId: ThreadId }),
    success: Schema.Array(TgReply),
    scope: AuthOrchestrationReadScope,
  },
  /** Send sends `text` when given, else the draft, exactly once; Skip leaves no trace in Telegram. */
  decideReply: {
    path: "/api/connections/tg/replies/decide",
    payload: Schema.Struct({
      id: Schema.String,
      action: Schema.Literals(["send", "skip"]),
      text: Schema.optional(
        Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(TG_REPLY_MAX_LENGTH)),
      ),
      /** The card's `version` as shown; absent from a caller that checked it another way. */
      version: Schema.optional(Schema.String),
    }),
    success: TgReply,
    scope: AuthOrchestrationOperateScope,
  },
} as const;
