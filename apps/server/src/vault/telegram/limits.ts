/** Pure rules for Telegram accounts. Telegram publishes no limits for user accounts; these are deliberately low. */
import type { TgMode, TgRole } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

/** Telegram's own service account, which sends login codes. */
export const SERVICE_CHAT_ID = 777000;
export const HISTORY_PAGE_MAX = 100;
export const HISTORY_PER_MINUTE = 20;
export const HISTORY_PER_DAY = 2_000;
export const DIALOGS_EVERY_MS = 30_000;
export const DIALOGS_CACHE_MS = 60_000;
const SEND_CODE_EVERY_MS = 10 * 60_000;
const SEND_CODES_PER_DAY = 3;
export const PASSWORD_TRIES = 3;
export const CODE_TRIES = 3;
export const LOGIN_LIMIT_MS = 5 * 60_000;
export const BUFFER_EVENTS = 5_000;
export const BUFFER_MS = 15 * 60_000;
export const TEXT_CHARS = 4_000;
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

/**
 * `observe` reads and nothing more. A broadcast channel, gigagroup or forum stops at `read` on
 * any account, since nobody answers there.
 */
export const allowedModes = (role: TgRole, capped: boolean): ReadonlyArray<TgMode> =>
  role === "observe" || capped ? ["off", "read"] : ["off", "read", "draft", "auto"];

/** The chats no account may bind: Telegram's code sender, bots, and the account's own Saved Messages. */
export const unbindable = (dialog: {
  readonly chatId: number;
  readonly bot: boolean;
  readonly self: boolean;
}) => dialog.chatId === SERVICE_CHAT_ID || dialog.bot || dialog.self;

export const isoOf = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
export const dayOf = (ms: number) => isoOf(ms).slice(0, 10);
const nextMidnight = (ms: number) => (Math.floor(ms / DAY_MS) + 1) * DAY_MS;

export type Taken<S> =
  | { readonly ok: true; readonly state: S }
  | { readonly ok: false; readonly retryAfterMs: number };

/** A sliding one-minute window of call times. */
export const takeMinute = (
  stamps: ReadonlyArray<number>,
  now: number,
  max: number,
): Taken<ReadonlyArray<number>> => {
  const recent = stamps.filter((at) => now - at < MINUTE_MS);
  return recent.length < max
    ? { ok: true, state: [...recent, now] }
    : { ok: false, retryAfterMs: MINUTE_MS - (now - recent[0]!) };
};

export interface DayCount {
  readonly date: string;
  readonly historyPages: number;
}

/** A counter that resets at midnight UTC. */
export const takeDay = (day: DayCount, now: number, max: number): Taken<DayCount> => {
  const date = dayOf(now);
  const used = day.date === date ? day.historyPages : 0;
  if (used < max) return { ok: true, state: { date, historyPages: used + 1 } };
  return { ok: false, retryAfterMs: nextMidnight(now) - now };
};

/** sendCode: one per phone per 10 minutes and three per day across phones. */
export const takeSendCode = (
  sent: ReadonlyArray<{ readonly phone: string; readonly at: number }>,
  phone: string,
  now: number,
): Taken<ReadonlyArray<{ readonly phone: string; readonly at: number }>> => {
  const today = sent.filter((entry) => dayOf(entry.at) === dayOf(now));
  const last = today.findLast((entry) => entry.phone === phone);
  if (last !== undefined && now - last.at < SEND_CODE_EVERY_MS)
    return { ok: false, retryAfterMs: SEND_CODE_EVERY_MS - (now - last.at) };
  if (today.length >= SEND_CODES_PER_DAY)
    return { ok: false, retryAfterMs: nextMidnight(now) - now };
  return { ok: true, state: [...today, { phone, at: now }] };
};

export const phoneTail = (phone: string | null) =>
  phone === null || phone.length < 2 ? null : phone.slice(-2);

/**
 * Who asks for a send: the owner's tap on a card, autopilot, or the holding reply the owner wrote
 * for a parent kept waiting. Both automatic actors count as autopilot.
 */
export type TgActor = "user" | "auto" | "hold";

const SEND_GAP_MS = 5_000;
const CHAT_SEND_GAP_MS = 20_000;
const SENDS_PER_DAY = { dm: 20, group: 10 } as const;
const ACCOUNT_SENDS_PER_DAY = 150;
const AUTO_SENDS_PER_DAY = 100;
const SEND_CHARS = 4_096;
export const SENT_IDS_KEPT = 50;
const HOUR_MS = 3_600_000;
/** How old the message a send answers may be. */
export const REPLY_AGE_MS: Record<TgActor, number> = {
  user: 48 * HOUR_MS,
  auto: 2 * HOUR_MS,
  hold: 48 * HOUR_MS,
};
/** The holding reply goes out at most once a day in a chat. */
export const HOLD_EVERY_MS = 24 * HOUR_MS;
/** Autopilot is set for at most this long at a time. */
export const AUTOPILOT_MAX_MS = 60 * 24 * HOUR_MS;

/** Autopilot answers while its end is ahead and nobody paused it. */
export const autopilotOn = (
  autopilot: { readonly until: number | null; readonly paused: boolean },
  now: number,
) => autopilot.until !== null && now < autopilot.until && !autopilot.paused;
/** Autopilot stays quiet in a chat this long after the owner wrote there. */
export const OWNER_QUIET_MS = 2 * HOUR_MS;
/** `PEER_FLOOD`: Telegram thinks the account spams, so it sends nothing for a day. */
export const PEER_FLOOD_MS = 24 * HOUR_MS;
export const sendDelay = (ms: number) => Math.min(Math.max(ms, 1_500), 15_000);

export interface SendDay {
  readonly date: string;
  readonly total: number;
  readonly auto: number;
  readonly chats: Readonly<Record<string, number>>;
}
export const NO_SENDS: SendDay = { date: "", total: 0, auto: 0, chats: {} };
export const NO_AUTOPILOT = {
  until: null,
  paused: false,
  holding: "",
  fallbackMinutes: 180,
  heldAt: {},
} as const;

/**
 * The send ceilings for one account: 5 s between sends, one per chat per 20 s, 20 a day in a
 * private chat and 10 in a group, 150 a day on the account with 100 of them autopilot. `gap`
 * marks the two spacing waits, which pass on their own within seconds.
 */
export const takeSend = (input: {
  readonly day: SendDay;
  readonly lastAt: number | null;
  readonly chatLastAt: number | null;
  readonly chatId: number;
  readonly kind: "dm" | "group";
  readonly actor: TgActor;
  readonly now: number;
}): Taken<SendDay> & { readonly gap?: boolean } => {
  const { now } = input;
  if (input.lastAt !== null && now - input.lastAt < SEND_GAP_MS)
    return { ok: false, retryAfterMs: SEND_GAP_MS - (now - input.lastAt), gap: true };
  if (input.chatLastAt !== null && now - input.chatLastAt < CHAT_SEND_GAP_MS)
    return { ok: false, retryAfterMs: CHAT_SEND_GAP_MS - (now - input.chatLastAt), gap: true };
  const date = dayOf(now);
  const day = input.day.date === date ? input.day : { ...NO_SENDS, date };
  const chat = day.chats[String(input.chatId)] ?? 0;
  if (
    chat >= SENDS_PER_DAY[input.kind] ||
    day.total >= ACCOUNT_SENDS_PER_DAY ||
    (input.actor !== "user" && day.auto >= AUTO_SENDS_PER_DAY)
  )
    return { ok: false, retryAfterMs: nextMidnight(now) - now, gap: false };
  return {
    ok: true,
    state: {
      date,
      total: day.total + 1,
      auto: day.auto + (input.actor === "user" ? 0 : 1),
      chats: { ...day.chats, [String(input.chatId)]: chat + 1 },
    },
  };
};

const LINK = /https?:\/\/|www\.|t\.me\/|\b[\w-]+\.(?:com|net|org|ua|ru|me|io|info)\b/iu;
const MENTION = /(?<![\w@])@\w{3,}/u;

/** Why a send's text is refused: empty, too long, or a link or mention from autopilot. */
export const sendTextRefusal = (text: string, actor: TgActor): string | undefined => {
  if (text.trim() === "") return "The reply is empty.";
  if (text.length > SEND_CHARS) return `A reply is at most ${SEND_CHARS} characters.`;
  if (actor !== "user" && (LINK.test(text) || MENTION.test(text)))
    return "Autopilot never sends a link or a mention.";
  return undefined;
};

const TgFaultKind = Schema.Literals([
  "flood",
  "peer_flood",
  "duplicate",
  "revoked",
  "password_needed",
  "code_invalid",
  "password_invalid",
  "peer_missing",
  "failed",
]);
export type TgFaultKind = typeof TgFaultKind.Type;

/** What a Telegram call failed with, without mtcute's types, so a fake client can throw it too. */
export class TgFault extends Schema.TaggedError<TgFault>()("TgFault", {
  kind: TgFaultKind,
  message: Schema.String,
  /** For `flood`: how long Telegram asked to wait. */
  seconds: Schema.Number,
}) {}

export const isTgFault = Schema.is(TgFault);

export const tgFault = (kind: TgFaultKind, message: string, seconds = 0) =>
  new TgFault({ kind, message, seconds });

const REVOKED = new Set([
  "AUTH_KEY_UNREGISTERED",
  "SESSION_REVOKED",
  "AUTH_KEY_DUPLICATED",
  "USER_DEACTIVATED",
  "USER_DEACTIVATED_BAN",
]);
const CODE_INVALID = new Set(["PHONE_CODE_INVALID", "PHONE_CODE_EMPTY", "PHONE_CODE_EXPIRED"]);

/** Classifies an RPC error text such as `FLOOD_WAIT_%d` (with `seconds`) or `FLOOD_WAIT_30`. */
export const faultOf = (text: string, seconds: number | undefined): TgFault => {
  const wait = /^(?:FLOOD|SLOWMODE|FLOOD_PREMIUM|FLOOD_TEST_PHONE)_WAIT_(\d+|%d)$/.exec(text);
  if (wait !== null) {
    const parsed = wait[1] === "%d" ? (seconds ?? 0) : Number(wait[1]);
    return tgFault("flood", "Telegram asked to slow down.", Math.max(1, parsed));
  }
  if (REVOKED.has(text)) return tgFault("revoked", "Telegram ended this session.");
  if (text === "SESSION_PASSWORD_NEEDED")
    return tgFault("password_needed", "This account has a password.");
  if (CODE_INVALID.has(text)) return tgFault("code_invalid", "That code did not work.");
  if (text === "PASSWORD_HASH_INVALID")
    return tgFault("password_invalid", "That password did not work.");
  if (text === "RANDOM_ID_DUPLICATE")
    return tgFault("duplicate", "Telegram already has a message with this send's id.");
  if (text === "PEER_FLOOD")
    return tgFault("peer_flood", "Telegram limited this account's messages for a day.");
  if (text === "PHONE_NUMBER_INVALID")
    return tgFault("failed", "Telegram does not know that phone number.");
  if (text === "PHONE_NUMBER_BANNED") return tgFault("failed", "Telegram banned that number.");
  return tgFault("failed", `Telegram refused: ${text}`);
};
