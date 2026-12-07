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

const TgFaultKind = Schema.Literals([
  "flood",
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
  if (text === "PHONE_NUMBER_INVALID")
    return tgFault("failed", "Telegram does not know that phone number.");
  if (text === "PHONE_NUMBER_BANNED") return tgFault("failed", "Telegram banned that number.");
  return tgFault("failed", `Telegram refused: ${text}`);
};
