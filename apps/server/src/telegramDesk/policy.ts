/**
 * Whether autopilot may send a draft on its own. These rules run first and are final: only a
 * draft that passes all of them goes on to the System One veto, which can still make it a card.
 */
import type { TgHeldReason } from "@t3tools/contracts";
import type { InboundOutput } from "./extract.ts";

const HOUR_MS = 3_600_000;
/** The vault's own limits for autopilot, checked here so the card can say why. */
const REPLY_AGE_MS = 2 * HOUR_MS;
const OWNER_QUIET_MS = 2 * HOUR_MS;
export const AUTO_PER_CHAT_DAY = 5;
const ROUTINE: ReadonlySet<InboundOutput["topic"]> = new Set([
  "absence",
  "schedule",
  "logistics",
  "thanks",
]);

const LINK = /https?:\/\/|www\.|t\.me\/|\b[\w-]+\.(?:com|net|org|ua|ru|me|io|info)\b/iu;
const MENTION = /(?<![\w@])@\w{3,}/u;
const PHONE = /\+?\d(?:[\s()-]*\d){8,}/u;
const MONEY =
  /[$€₴₽]\s?\d|\d[\d\s.,]*\s?(?:грн|гривн|гривен|гривень|uah|руб|₽|₴|\$|€|usd|eur|євро|евро|долар|доллар)/iu;

export interface PolicyInput {
  readonly topic: InboundOutput["topic"];
  /** The draft after the server's checks; "" when none survived. */
  readonly draft: string;
  readonly basis: ReadonlyArray<string>;
  /** The note ids the prompt showed. */
  readonly noteIds: ReadonlyArray<string>;
  /** The owner or an approved card answered in this chat before. */
  readonly answeredBefore: boolean;
  /** When the owner last wrote in the chat. */
  readonly ownerAt: number | null;
  /** Autopilot replies in this chat over the last day. */
  readonly autoToday: number;
  /** When the parent's message arrived. */
  readonly messageAt: number;
  readonly now: number;
}

export type PolicyDecision =
  | { readonly act: "send" }
  | { readonly act: "card"; readonly held: TgHeldReason };

export function autopilotPolicy(input: PolicyInput): PolicyDecision {
  const card = (held: TgHeldReason): PolicyDecision => ({ act: "card", held });
  if (input.draft === "") return card("no_draft");
  if (!ROUTINE.has(input.topic)) return card("topic");
  if (input.basis.length === 0 || !input.basis.every((id) => input.noteIds.includes(id)))
    return card("basis");
  if ([LINK, MENTION, PHONE, MONEY].some((pattern) => pattern.test(input.draft)))
    return card("contact");
  if (!input.answeredBefore) return card("first");
  if (input.ownerAt !== null && input.now - input.ownerAt < OWNER_QUIET_MS) return card("cooldown");
  if (input.now - input.messageAt > REPLY_AGE_MS) return card("old");
  if (input.autoToday >= AUTO_PER_CHAT_DAY) return card("chat_cap");
  return { act: "send" };
}
