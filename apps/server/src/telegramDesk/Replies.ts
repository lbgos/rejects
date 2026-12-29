/**
 * Replies the bot drafted for parents. A card waits until the owner decides; only `decide` makes
 * the vault send, once, from the account that holds the chat, with exactly the text she saw or
 * wrote. A move, her own answer in the chat or a newer burst closes a card.
 */
import {
  CARD_WITHDRAWN,
  type CardRun,
  RunId,
  TG_REPLY_MAX_LENGTH,
  type TgHeldReason,
  type TgReply,
  type TgReplyStatus,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Notifications from "../bots/BotNotifications.ts";
import { BotSwitch } from "../bots/BotSwitch.ts";
import { type ChatLanguage, chatLanguageOf } from "../bots/language.ts";
import * as RunCards from "../bots/RunCards.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import { type CardButton, Telegram, type TelegramError } from "../telegram/Telegram.ts";
import { VaultClient } from "../connections/VaultClient.ts";
import { autopilotOn } from "../vault/telegram/limits.ts";
import { TgSendResult, TgVaultState } from "../vault/telegram/wire.ts";
import { plainWhy } from "./extract.ts";
import { TelegramDeskStore } from "./TelegramDeskStore.ts";

export class RepliesError extends Schema.TaggedError<RepliesError>()("RepliesError", {
  message: Schema.String,
}) {}

/** A card stays open this long after the parent's message, the vault's 48 h limit for a reply. */
const WINDOW_MS = 48 * 3_600_000;
/** A send the vault did not answer is asked again with the same key after this. */
const RETRY_SENDING_MS = 60_000;
/** The vault's limit on how old a message autopilot may answer. */
const AUTO_AGE_MS = 2 * 3_600_000;
const EXCERPT_CHARS = 300;
const SEND_TIMEOUT_MS = 40_000;
/** How long the account shows typing before a reply: 2 s plus 50 ms a character, at most 12 s. */
const typingMs = (text: string) => Math.min(12_000, 2_000 + 50 * text.length);

const isBrief = (sent: TgSendResult) => sent.brief === true || sent.gap === true;

/**
 * When a send that did not go out may try again: at its `retryAfter`, a spacing, flood or slow-mode
 * wait or a day cap's reset, while that is before `until`. Telegram's day limit never.
 */
const retryWithin = (sent: TgSendResult, at: number, until: number): number | null => {
  if (sent.peerFlood || sent.retryAfter === null) return null;
  const retryAt = at + sent.retryAfter * 1000;
  return retryAt < until ? retryAt : null;
};

export interface NewReply {
  readonly botThreadId: ThreadId;
  readonly accountKey: string;
  readonly chatId: number;
  readonly chatTitle: string;
  readonly chatKind: "dm" | "group" | "channel";
  /** The parent's message the reply answers. */
  readonly replyTo: number;
  readonly excerpt: string;
  readonly draft: string;
  readonly topic: string;
  readonly why: string;
  readonly at: string;
  /** In an Auto chat: why autopilot left it to the owner. */
  readonly held?: TgHeldReason | undefined;
  /** When the owner's holding reply goes to the parent if nobody decided by then. */
  readonly fallbackAt?: string | undefined;
  /** Unset on the cards the desk drafts itself. */
  readonly openedBy?: CardRun | undefined;
}

/** Autopilot on one desk account as the vault reports it. */
export interface Autopilot {
  readonly on: boolean;
  /** No end set, or it passed: unlike a pause, nothing waits for it. */
  readonly ended: boolean;
  readonly holding: string;
  readonly fallbackMinutes: number;
}

/** What autopilot did on an account since a time: sent, held, and held with the check offline. */
export interface AutopilotDay {
  readonly sent: number;
  readonly held: number;
  readonly offline: number;
  readonly heldCards: ReadonlyArray<{ readonly chatTitle: string; readonly held: TgHeldReason }>;
}

/** The owner's BotFather chat, as the Telegram service offers it; absent until it is linked. */
export interface CardSink {
  readonly send: (
    text: string,
    buttons: ReadonlyArray<CardButton>,
  ) => Effect.Effect<number, TelegramError>;
  readonly edit: (
    messageId: number,
    text: string,
    buttons?: ReadonlyArray<CardButton>,
  ) => Effect.Effect<void, TelegramError>;
}

const CARD_PREFIX = "rp:";
/** The digest's Pause autopilot button in the owner's Telegram chat: `ap:<accountKey>`. */
export const AUTOPILOT_PREFIX = "ap:";
const PAUSE_LABEL = {
  en: "Pause autopilot",
  uk: "Призупинити автопілот",
  ru: "Приостановить автопилот",
} as const;
export const autopilotButton = (accountKey: string, language: ChatLanguage): CardButton => ({
  text: PAUSE_LABEL[language],
  data: `${AUTOPILOT_PREFIX}${accountKey}`,
});

export class Replies extends Context.Service<
  Replies,
  {
    /** A new card; it closes the chat's pending one. */
    readonly create: (reply: NewReply) => Effect.Effect<TgReply, RepliesError>;
    /**
     * Autopilot sends the draft once, as `auto`; whatever the vault refuses stays a card for the
     * owner. It closes the chat's pending card like `create`.
     */
    readonly auto: (reply: NewReply) => Effect.Effect<TgReply, RepliesError>;
    /** Autopilot on an account, or none when the vault does not answer. */
    readonly autopilot: (accountKey: string) => Effect.Effect<Option.Option<Autopilot>>;
    /** What autopilot needs to know about a chat before it answers there. */
    readonly chatFacts: (
      botThreadId: string,
      chatId: number,
    ) => Effect.Effect<
      {
        readonly answeredBefore: boolean;
        readonly ownerAt: number | null;
        readonly autoToday: number;
      },
      RepliesError
    >;
    readonly autopilotDay: (
      accountKey: string,
      since: string,
    ) => Effect.Effect<AutopilotDay, RepliesError>;
    readonly list: (botThreadId: ThreadId) => Effect.Effect<ReadonlyArray<TgReply>, RepliesError>;
    readonly decide: (input: {
      readonly id: string;
      readonly action: "send" | "skip";
      readonly text?: string | undefined;
      readonly version?: string | undefined;
    }) => Effect.Effect<TgReply, RepliesError>;
    /** Closes pending cards: the owner answered herself, or the chats moved to another account. */
    readonly supersede: (
      botThreadId: string,
      chatIds: ReadonlyArray<number>,
    ) => Effect.Effect<void, RepliesError>;
    /** Asks the vault again for sends it did not answer, and closes cards past their window. */
    readonly tick: Effect.Effect<void>;
    /** Keeps a card for each reply in the owner's Telegram chat from now on. */
    readonly attach: (sink: CardSink) => Effect.Effect<void>;
    /** A tap on a card button, `rp:<id>:<s|e|i>:<nonce>`; the answer Telegram shows. */
    readonly tap: (data: string) => Effect.Effect<string | undefined>;
    /** The owner's reply to a card replaces its draft; false when it is not an open card. */
    readonly revise: (cardMessageId: number, text: string) => Effect.Effect<boolean>;
    /** A message with buttons in the owner's Telegram chat, when it is linked. */
    readonly notice: (text: string, buttons: ReadonlyArray<CardButton>) => Effect.Effect<void>;
  }
>()("t3/telegramDesk/Replies") {}

interface ReplyRow {
  readonly id: string;
  readonly botThreadId: string;
  readonly accountKey: string;
  readonly chatId: number;
  readonly chatTitle: string;
  readonly chatKind: string;
  readonly replyTo: number;
  readonly excerpt: string;
  readonly draft: string;
  readonly why: string;
  readonly status: TgReplyStatus;
  readonly sentText: string | null;
  readonly edited: number;
  readonly revised: number;
  readonly nonce: string;
  readonly cardMessageId: number | null;
  readonly cardState: string | null;
  readonly error: string | null;
  readonly mayHaveSent: number;
  readonly retryAt: string | null;
  readonly createdAt: string;
  readonly decidedAt: string | null;
  readonly windowEndsAt: string;
  readonly actor: "user" | "auto";
  readonly held: TgHeldReason | null;
  readonly fallbackAt: string | null;
  readonly holdingAt: string | null;
  readonly openedByThread: string | null;
  readonly openedByRun: string | null;
}

const NO_ANSWER = "The vault did not answer in time.";
const NOT_CONFIRMED = "Telegram did not confirm the send. Sending again never posts a second copy.";
const endUnknown = ({ status, mayHaveSent }: Pick<ReplyRow, "status" | "mayHaveSent">) =>
  mayHaveSent === 1 && status !== "sent"
    ? { endUnknown: true }
    : status === "pending" || status === "sending"
      ? {}
      : { endUnknown: false };
const view = (row: ReplyRow): TgReply => ({
  id: row.id,
  chatId: row.chatId,
  chatTitle: row.chatTitle,
  excerpt: row.excerpt,
  draft: row.draft,
  why: row.why,
  status: row.status,
  version: row.nonce,
  sentText: row.sentText,
  edited: row.edited === 1 || row.revised === 1,
  error: row.error,
  ...endUnknown(row),
  retryAt: row.retryAt,
  held: row.held,
  auto: row.actor === "auto",
  holdingAt: row.holdingAt,
  createdAt: row.createdAt,
});

const clip = (text: string, length: number) =>
  text.length > length ? `${text.slice(0, length - 1)}…` : text;

const CARD = {
  send: { en: "Send", uk: "Надіслати", ru: "Отправить" },
  edit: { en: "Edit", uk: "Змінити", ru: "Изменить" },
  skip: { en: "Skip", uk: "Пропустити", ru: "Пропустить" },
  editHint: {
    en: "Reply to this card with the text to send.",
    uk: "Дайте відповідь на цю картку текстом, який треба надіслати.",
    ru: "Ответьте на эту карточку текстом, который нужно отправить.",
  },
  stale: {
    en: "This card is out of date.",
    uk: "Ця картка застаріла.",
    ru: "Эта карточка устарела.",
  },
  noDraft: {
    en: "No draft. Reply to this card with your text.",
    uk: "Чернетки немає. Дайте відповідь на картку своїм текстом.",
    ru: "Черновика нет. Ответьте на карточку своим текстом.",
  },
  sending: { en: "⏳ Sending…", uk: "⏳ Надсилання…", ru: "⏳ Отправка…" },
  sent: { en: "✅ Sent", uk: "✅ Надіслано", ru: "✅ Отправлено" },
  skipped: { en: "Skipped", uk: "Пропущено", ru: "Пропущено" },
  superseded: {
    en: "Closed: a newer message, your own answer or a move replaced it.",
    uk: "Закрито: її замінило новіше повідомлення, ваша відповідь або перенесення чату.",
    ru: "Закрыто: её заменило более новое сообщение, ваш ответ или перенос чата.",
  },
  lapsed: {
    en: "Closed: the parent’s message is too old to answer.",
    uk: "Закрито: повідомлення батьків надто давнє для відповіді.",
    ru: "Закрыто: сообщение родителей слишком старое для ответа.",
  },
  failed: { en: "Not sent", uk: "Не надіслано", ru: "Не отправлено" },
} as const;

/** Why autopilot left a reply to the owner, on her Telegram card. */
const HELD: Record<TgHeldReason, Record<ChatLanguage, string>> = {
  no_draft: {
    en: "Autopilot had no reply it could send.",
    uk: "Автопілот не мав відповіді, яку можна надіслати.",
    ru: "У автопилота не было ответа, который можно отправить.",
  },
  topic: {
    en: "Autopilot never answers this topic.",
    uk: "Автопілот не відповідає на цю тему.",
    ru: "Автопилот не отвечает на эту тему.",
  },
  basis: {
    en: "None of your notes covers this.",
    uk: "Жодна ваша нотатка цього не покриває.",
    ru: "Ни одна ваша заметка этого не покрывает.",
  },
  contact: {
    en: "The reply has a link, a phone number or an amount.",
    uk: "У відповіді є посилання, телефон або сума.",
    ru: "В ответе есть ссылка, телефон или сумма.",
  },
  first: {
    en: "The first message in this chat.",
    uk: "Перше повідомлення в цьому чаті.",
    ru: "Первое сообщение в этом чате.",
  },
  cooldown: {
    en: "You wrote in this chat less than 2 hours ago.",
    uk: "Ви писали в цьому чаті менш ніж 2 години тому.",
    ru: "Вы писали в этом чате меньше 2 часов назад.",
  },
  chat_cap: {
    en: "Autopilot already answered 5 times here today.",
    uk: "Автопілот уже відповів тут 5 разів за день.",
    ru: "Автопилот уже ответил здесь 5 раз за день.",
  },
  old: {
    en: "The message is more than 2 hours old.",
    uk: "Повідомленню понад 2 години.",
    ru: "Сообщению больше 2 часов.",
  },
  veto: {
    en: "The safety check stopped it.",
    uk: "Перевірка безпеки зупинила її.",
    ru: "Проверка безопасности остановила его.",
  },
  offline: {
    en: "The safety check was offline.",
    uk: "Перевірка безпеки була недоступна.",
    ru: "Проверка безопасности была недоступна.",
  },
  limit: {
    en: "Telegram's or the account's limits held it.",
    uk: "Її затримали ліміти Telegram або акаунта.",
    ru: "Его задержали лимиты Telegram или аккаунта.",
  },
};

/** The card in the owner's BotFather chat: the chat, the parent's words, the draft, its state. */
const cardText = (reply: TgReply, language: ChatLanguage): string => {
  const state =
    reply.status === "pending"
      ? (reply.error ?? (reply.held === null ? null : `🤖 ${HELD[reply.held][language]}`))
      : reply.status === "failed"
        ? `${CARD.failed[language]}: ${reply.error ?? ""}`
        : reply.status === "sent" && reply.error !== null
          ? `${CARD.sent[language]}. ${reply.error}`
          : reply.error === CARD_WITHDRAWN
            ? RunCards.WITHDRAWN[language]
            : CARD[reply.status][language];
  const text = reply.status === "sent" ? (reply.sentText ?? reply.draft) : reply.draft;
  return clip(
    [
      `↩️ ${reply.chatTitle}`,
      `«${clip(reply.excerpt, EXCERPT_CHARS)}»`,
      "",
      text || CARD.noDraft[language],
      ...(reply.status === "pending" && reply.why ? ["", reply.why] : []),
      ...(state ? ["", state] : []),
    ].join("\n"),
    TG_REPLY_MAX_LENGTH,
  );
};

const DIGEST = {
  head: {
    en: "Autopilot, last 24 hours: {sent} sent, {held} left to you.",
    uk: "Автопілот за добу: надіслано {sent}, залишено вам {held}.",
    ru: "Автопилот за сутки: отправлено {sent}, оставлено вам {held}.",
  },
  offline: {
    en: "{count} of them because the safety check was offline.",
    uk: "Із них через недоступну перевірку безпеки: {count}.",
    ru: "Из них из-за недоступной проверки безопасности: {count}.",
  },
} as const;
const DIGEST_HELD_LINES = 8;

/** The autopilot lines of the morning digest: a template filled by code, no model. */
export const autopilotDigest = (day: AutopilotDay, language: ChatLanguage): string =>
  [
    DIGEST.head[language].replace("{sent}", String(day.sent)).replace("{held}", String(day.held)),
    ...(day.offline > 0 ? [DIGEST.offline[language].replace("{count}", String(day.offline))] : []),
    ...day.heldCards
      .slice(-DIGEST_HELD_LINES)
      .map((card) => `• ${clip(card.chatTitle, 60)}: ${HELD[card.held][language]}`),
  ].join("\n");

const cardButtons = (
  reply: Pick<TgReply, "id" | "draft">,
  nonce: string,
  language: ChatLanguage,
): ReadonlyArray<CardButton> => [
  ...(reply.draft
    ? [{ text: CARD.send[language], data: `${CARD_PREFIX}${reply.id}:s:${nonce}` }]
    : []),
  { text: CARD.edit[language], data: `${CARD_PREFIX}${reply.id}:e:${nonce}` },
  { text: CARD.skip[language], data: `${CARD_PREFIX}${reply.id}:i:${nonce}` },
];

const make = Effect.gen(function* () {
  const botSwitch = yield* BotSwitch;
  const sql = yield* SqlClient.SqlClient;
  const vault = yield* VaultClient;
  const store = yield* TelegramDeskStore;
  const notifications = yield* Effect.serviceOption(Notifications.BotNotifications);
  const threads = yield* Effect.serviceOption(Threads.ThreadManagementService);
  let sink: CardSink | undefined;
  const fail = (message: string) => new RepliesError({ message });
  const failed = Effect.mapError(() => fail("Could not read or save Telegram replies."));
  const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
  const now = Clock.currentTimeMillis;

  const columns = sql`
    id, bot_thread_id AS "botThreadId", account_key AS "accountKey", chat_id AS "chatId",
    chat_title AS "chatTitle", chat_kind AS "chatKind", reply_to AS "replyTo", excerpt, draft, why,
    status, sent_text AS "sentText", edited, revised, nonce, card_message_id AS "cardMessageId",
    card_state AS "cardState", error, may_have_sent AS "mayHaveSent", retry_at AS "retryAt",
    created_at AS "createdAt", decided_at AS "decidedAt", window_ends_at AS "windowEndsAt",
    actor, held, fallback_at AS "fallbackAt", holding_at AS "holdingAt",
    opened_by_thread AS "openedByThread", opened_by_run AS "openedByRun"
  `;
  const byId = (id: string) =>
    sql<ReplyRow>`SELECT ${columns} FROM bot_replies WHERE id = ${id}`.pipe(
      failed,
      Effect.map((rows) => rows[0]),
    );
  const reload = (id: string) =>
    byId(id).pipe(
      Effect.flatMap((row) =>
        row === undefined ? Effect.fail(fail("That reply is gone.")) : Effect.succeed(view(row)),
      ),
    );

  const languageOf = (botThreadId: string) =>
    Option.isNone(threads)
      ? Effect.succeed<ChatLanguage>("en")
      : chatLanguageOf(threads.value, botThreadId as ThreadId).pipe(
          Effect.orElseSucceed((): ChatLanguage => "en"),
        );

  /**
   * Brings every card up to date with its reply: a new one for an open reply without a card, an
   * edit for one whose state changed. A card that fails waits for the next change or tick.
   */
  const syncCards = Effect.gen(function* () {
    const target = sink;
    if (target === undefined) return;
    const rows = yield* sql<ReplyRow>`
      SELECT ${columns} FROM bot_replies
      WHERE (status = 'pending' AND card_message_id IS NULL)
        OR (card_message_id IS NOT NULL
          AND card_state IS NOT (status || ':' || nonce || ':' || COALESCE(error, '')))
      ORDER BY created_at
      LIMIT 20
    `;
    for (const row of rows) {
      const language = yield* languageOf(row.botThreadId);
      const reply = view(row);
      const text = cardText(reply, language);
      const buttons =
        row.status === "pending" ? cardButtons(reply, row.nonce, language) : undefined;
      const state = `${row.status}:${row.nonce}:${row.error ?? ""}`;
      const shown =
        row.cardMessageId === null
          ? target.send(text, buttons ?? [])
          : target.edit(row.cardMessageId, text, buttons).pipe(Effect.as(row.cardMessageId));
      const messageId = yield* shown.pipe(Effect.option);
      if (Option.isNone(messageId)) continue;
      yield* sql`
        UPDATE bot_replies SET card_message_id = ${messageId.value}, card_state = ${state}
        WHERE id = ${row.id}
      `;
    }
  }).pipe(
    Effect.catchCause((cause) => Effect.logWarning("telegram reply cards failed", { cause })),
  );

  const push = (botThreadId: string, text: string, quiet = false) =>
    Option.isNone(notifications)
      ? Effect.void
      : notifications.value
          .notify(botThreadId as ThreadId, text, { inChat: true, quiet })
          .pipe(Effect.ignore({ log: true }));

  /** A sent reply as the server stores it: hers when she edited it, else the desk's; `reply_to` is
   * the message it answered, quoted or not, so later cards know which message it answered. */
  const recordSent = (
    row: ReplyRow,
    messageId: number,
    text: string,
    edited: boolean,
    at: string,
  ) =>
    sql`
      INSERT INTO tg_messages (account_key, chat_id, message_id, bot_thread_id, at, sender,
        sender_id, sender_name, text, media, reply_to, mentioned, forwarded)
      VALUES (${row.accountKey}, ${row.chatId}, ${messageId}, ${row.botThreadId}, ${at},
        ${edited ? "owner" : "desk"}, 0, '', ${text}, NULL, ${row.replyTo}, 0, 0)
      ON CONFLICT (account_key, chat_id, message_id, bot_thread_id) DO UPDATE SET
        sender = excluded.sender, reply_to = excluded.reply_to
    `;

  /** A send that did not go out opens the card again, unless a newer one took the chat. */
  const reopen = Effect.fn("Replies.reopen")(function* (
    row: ReplyRow,
    error: string,
    retryAt: string | null,
    at: string,
  ) {
    const newer = yield* sql<{ readonly id: string }>`
      SELECT id FROM bot_replies
      WHERE bot_thread_id = ${row.botThreadId} AND chat_id = ${row.chatId} AND status = 'pending'
    `;
    const held = row.actor === "auto" ? (row.held ?? "limit") : row.held;
    yield* sql`
      UPDATE bot_replies SET status = ${newer.length > 0 ? "superseded" : "pending"},
        error = ${error}, retry_at = ${retryAt}, sent_text = NULL, held = ${held},
        actor = 'user', decided_at = ${row.actor === "auto" ? null : at}
      WHERE id = ${row.id} AND status = 'sending'
    `;
    if (row.actor === "auto" && newer.length === 0)
      yield* push(row.botThreadId, `Reply ready for ${row.chatTitle}`);
  });

  /** One vault send for a row already marked `sending`; its id is the send key. */
  const deliver = Effect.fn("Replies.deliver")(function* (row: ReplyRow, text: string) {
    const edited = text !== row.draft || row.revised === 1;
    const result = yield* vault
      .call(
        "/tg/send",
        {
          accountKey: row.accountKey,
          chatId: row.chatId,
          replyTo: row.replyTo,
          text,
          actor: row.actor,
          delayMs: typingMs(text),
          key: row.id,
        },
        TgSendResult,
        { timeoutMs: SEND_TIMEOUT_MS },
      )
      .pipe(Effect.result);
    const at = iso(yield* now);
    // Kept through every later send and end of the card, until one is known to be sent.
    if (
      result._tag === "Failure"
        ? result.failure.unavailable
        : result.success.outcome === "unconfirmed"
    )
      yield* sql`UPDATE bot_replies SET may_have_sent = 1 WHERE id = ${row.id}`;
    if (result._tag === "Failure") {
      // The vault may have sent before the answer was lost: the row stays `sending` and the
      // next tick asks again with the same key, which the vault answers without a second send.
      if (result.failure.unavailable) return;
      // What the vault refuses autopilot is the owner's to decide.
      if (row.actor === "auto") return yield* reopen(row, result.failure.message, null, at);
      yield* sql`
        UPDATE bot_replies SET status = 'failed', error = ${result.failure.message},
          decided_at = ${at}
        WHERE id = ${row.id} AND status = 'sending'
      `;
      return;
    }
    const sent = result.success;
    if (sent.outcome === "delivered") {
      // An earlier attempt landed before she edited the card: say so and keep the words that went out.
      const words = sent.delivered ?? null;
      const error =
        words === null
          ? "Your edit did not go out: the earlier version was already delivered. Its text is in the chat."
          : "Your edit did not go out: the earlier version was already delivered.";
      const wordsEdited = words !== null && words !== row.draft;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`
            UPDATE bot_replies SET status = 'sent', sent_message_id = ${sent.messageId},
              sent_text = ${words}, edited = ${wordsEdited ? 1 : 0}, error = ${error},
              retry_at = NULL, decided_at = ${at}
            WHERE id = ${row.id}
          `;
          if (sent.messageId !== null && words !== null)
            yield* recordSent(row, sent.messageId, words, wordsEdited, at);
        }),
      );
      return;
    }
    if (sent.messageId !== null) {
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`
            UPDATE bot_replies SET status = 'sent', sent_message_id = ${sent.messageId},
              error = NULL, retry_at = NULL, decided_at = ${at}
            WHERE id = ${row.id}
          `;
          yield* recordSent(row, sent.messageId!, text, edited, at);
        }),
      );
      return;
    }
    if (sent.outcome === "answered") {
      yield* sql`
        UPDATE bot_replies SET status = 'superseded', sent_text = NULL, decided_at = ${at},
          error = 'You already answered this message in Telegram.'
        WHERE id = ${row.id} AND status = 'sending'
      `;
      return;
    }
    // Autopilot waits out any wait inside its 2 h; her tap waits out only a brief one, and a
    // longer one reopens her card. Either goes out with the same key.
    if (row.actor === "auto" || isBrief(sent)) {
      const window = Date.parse(row.windowEndsAt);
      const retryAt = retryWithin(
        sent,
        Date.parse(at),
        row.actor === "auto" ? window - WINDOW_MS + AUTO_AGE_MS : window,
      );
      if (retryAt !== null) {
        yield* sql`
          UPDATE bot_replies SET retry_at = ${iso(retryAt)}
          WHERE id = ${row.id} AND status = 'sending'
        `;
        return;
      }
    }
    // A ceiling, Telegram's wait or an unconfirmed send: the card opens again unless a newer one
    // took the chat. After an unconfirmed send she looks first; a landed one reads as answered.
    const retryAt =
      sent.outcome === "unconfirmed" ? null : iso(Date.parse(at) + (sent.retryAfter ?? 60) * 1000);
    const error =
      sent.outcome === "unconfirmed"
        ? NOT_CONFIRMED
        : sent.peerFlood
          ? "Telegram limited this account's messages for a day."
          : "Telegram's limits hold this reply for now.";
    yield* reopen(row, error, retryAt, at);
    if (sent.peerFlood)
      yield* push(
        row.botThreadId,
        "Telegram limited the kindergarten account's messages for a day. Replies wait until then.",
      );
  });

  const supersede = Effect.fn("Replies.supersede")(function* (
    botThreadId: string,
    chatIds: ReadonlyArray<number>,
  ) {
    if (chatIds.length === 0) return;
    const at = iso(yield* now);
    yield* sql`
      UPDATE bot_replies SET status = 'superseded', decided_at = ${at}
      WHERE bot_thread_id = ${botThreadId} AND status = 'pending'
        AND chat_id IN ${sql.in(chatIds)}
    `.pipe(failed);
    yield* syncCards;
  });

  const withdrawStopped = yield* (yield* RunCards.RunCards).attach({
    cards: sql<ReplyRow>`SELECT ${columns} FROM bot_replies WHERE opened_by_run IS NOT NULL`.pipe(
      Effect.map((rows) =>
        rows.map((row) => ({
          id: row.id,
          kind: { what: "a Telegram reply", tool: "tg_draft" },
          openedBy: {
            threadId: ThreadId.make(row.openedByThread!),
            runId: RunId.make(row.openedByRun!),
          },
          open: row.status === "pending",
          withdrawn: row.error === CARD_WITHDRAWN,
        })),
      ),
    ),
    withdraw: Effect.fn("Replies.withdraw")(function* (ids) {
      // Decided and open again means that a limit held a send she had already approved: it stays.
      yield* sql`
        UPDATE bot_replies SET status = 'superseded', error = ${CARD_WITHDRAWN},
          decided_at = ${iso(yield* now)}
        WHERE status = 'pending' AND decided_at IS NULL AND id IN ${sql.in([...ids])}
      `;
      yield* syncCards;
    }),
  });

  const decideOnce = Effect.fn("Replies.decideOnce")(function* (input: {
    readonly id: string;
    readonly action: "send" | "skip";
    readonly text?: string | undefined;
    readonly version?: string | undefined;
  }) {
    if (input.action === "send")
      yield* withdrawStopped(input.id).pipe(Effect.mapError((error) => fail(error.message)));
    const row = yield* byId(input.id);
    if (row === undefined) return yield* fail("That reply is gone.");
    const at = iso(yield* now);
    const closed = (status: TgReplyStatus) =>
      status === "superseded"
        ? "This card is closed: a newer message, your own answer or a move replaced it."
        : "This reply was already decided.";
    const refused = (now: { readonly status: TgReplyStatus; readonly error: string | null }) =>
      fail(RunCards.answered(now, closed(now.status)));
    if (row.status !== "pending") return yield* refused(row);
    if (input.version !== undefined && input.version !== row.nonce)
      return yield* fail("This reply changed in Telegram. Check the new text and send again.");
    if (input.action === "skip") {
      const done = yield* sql<{ readonly id: string }>`
        UPDATE bot_replies SET status = 'skipped', decided_at = ${at}
        WHERE id = ${row.id} AND status = 'pending'
        RETURNING id
      `.pipe(failed);
      if (done.length === 0) return yield* refused(yield* reload(row.id));
      return yield* reload(row.id);
    }
    const text = (input.text ?? row.draft).trim();
    if (text === "") return yield* fail("Write the reply first.");
    if (text.length > TG_REPLY_MAX_LENGTH)
      return yield* fail(`A reply is at most ${TG_REPLY_MAX_LENGTH} characters.`);
    if (row.windowEndsAt <= at) return yield* fail("The parent's message is too old to answer.");
    // The account that holds the chat now must be the card's, or the card is stale.
    const chat = (yield* store.chats.pipe(failed)).find(
      (candidate) => candidate.botThreadId === row.botThreadId && candidate.chatId === row.chatId,
    );
    if (
      chat === undefined ||
      chat.accountKey !== row.accountKey ||
      (chat.mode !== "draft" && chat.mode !== "auto")
    ) {
      yield* supersede(row.botThreadId, [row.chatId]);
      return yield* fail("This chat moved or left Draft mode, so the card is closed.");
    }
    const claimed = yield* sql<{ readonly id: string }>`
      UPDATE bot_replies SET status = 'sending', sent_text = ${text},
        edited = ${text === row.draft && row.revised === 0 ? 0 : 1}, error = NULL,
        retry_at = NULL, decided_at = ${at}, actor = 'user'
      WHERE id = ${row.id} AND status = 'pending'
      RETURNING id
    `.pipe(failed);
    if (claimed.length === 0) return yield* refused(yield* reload(row.id));
    yield* deliver({ ...row, actor: "user" }, text).pipe(failed);
    return yield* reload(row.id);
  });

  /** Stores a reply and closes the chat's pending one: a card, or an autopilot send under way. */
  const insert = Effect.fn("Replies.insert")(function* (reply: NewReply, actor: "user" | "auto") {
    const at = iso(yield* now);
    const ends = iso(Date.parse(reply.at) + WINDOW_MS);
    const draft = clip(reply.draft, TG_REPLY_MAX_LENGTH);
    const rows = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`
            UPDATE bot_replies SET status = 'superseded', decided_at = ${at}
            WHERE bot_thread_id = ${reply.botThreadId} AND chat_id = ${reply.chatId}
              AND status = 'pending'
          `;
          return yield* sql<{ readonly id: string }>`
            INSERT INTO bot_replies (id, bot_thread_id, account_key, chat_id, chat_title,
              chat_kind, reply_to, excerpt, draft, topic, why, status, nonce, created_at,
              window_ends_at, actor, held, fallback_at, sent_text, decided_at,
              opened_by_thread, opened_by_run)
            VALUES ('r' || lower(hex(randomblob(8))), ${reply.botThreadId}, ${reply.accountKey},
              ${reply.chatId}, ${reply.chatTitle}, ${reply.chatKind}, ${reply.replyTo},
              ${clip(reply.excerpt, EXCERPT_CHARS)}, ${draft}, ${reply.topic},
              ${clip(plainWhy(reply.why), 200)}, ${actor === "auto" ? "sending" : "pending"},
              lower(hex(randomblob(4))), ${at}, ${ends}, ${actor}, ${reply.held ?? null},
              ${reply.fallbackAt ?? null}, ${actor === "auto" ? draft : null},
              ${actor === "auto" ? at : null}, ${reply.openedBy?.threadId ?? null},
              ${reply.openedBy?.runId ?? null})
            RETURNING id
          `;
        }),
      )
      .pipe(failed);
    return rows[0]!.id;
  });

  const autopilot = Effect.fn("Replies.autopilot")(function* (accountKey: string) {
    const state = yield* vault.call("/tg/state", {}, TgVaultState).pipe(Effect.option);
    if (Option.isNone(state)) return Option.none<Autopilot>();
    const pilot = state.value.accounts.find((account) => account.key === accountKey)?.autopilot;
    if (pilot === undefined || pilot === null) return Option.none<Autopilot>();
    const until = pilot.until === null ? null : Date.parse(pilot.until);
    const at = yield* now;
    return Option.some({
      on: autopilotOn({ until, paused: pilot.paused }, at),
      ended: until === null || at >= until,
      holding: pilot.holding,
      fallbackMinutes: pilot.fallbackMinutes,
    } satisfies Autopilot);
  });

  /**
   * The holding reply for cards nobody decided in time: once per card, never the draft. The
   * vault sends it only as the owner wrote it, in an Auto chat, once a day per chat.
   */
  const holdingReplies = Effect.fn("Replies.holdingReplies")(function* (at: number) {
    const due = yield* sql<ReplyRow>`
      SELECT ${columns} FROM bot_replies
      WHERE status = 'pending' AND holding_at IS NULL AND fallback_at IS NOT NULL
        AND fallback_at <= ${iso(at)}
    `;
    const onSince = iso((yield* botSwitch.onSince) ?? 0);
    const pilots = new Map<string, Option.Option<Autopilot>>();
    const giveUp = (row: ReplyRow) =>
      sql`UPDATE bot_replies SET fallback_at = NULL WHERE id = ${row.id}`;
    for (const row of due) {
      if (row.fallbackAt !== null && row.fallbackAt < onSince) {
        yield* giveUp(row);
        continue;
      }
      if (!pilots.has(row.accountKey)) pilots.set(row.accountKey, yield* autopilot(row.accountKey));
      const pilot = pilots.get(row.accountKey) ?? Option.none();
      if (Option.isSome(pilot) && pilot.value.ended) {
        yield* giveUp(row);
        continue;
      }
      // Paused or unreadable: it waits, and goes out if autopilot runs again in time.
      if (Option.isNone(pilot) || !pilot.value.on || pilot.value.holding === "") continue;
      const result = yield* vault
        .call(
          "/tg/send",
          {
            accountKey: row.accountKey,
            chatId: row.chatId,
            replyTo: row.replyTo,
            text: pilot.value.holding,
            actor: "hold",
            delayMs: typingMs(pilot.value.holding),
            key: `hold:${row.id}`,
          },
          TgSendResult,
          { timeoutMs: SEND_TIMEOUT_MS },
        )
        .pipe(Effect.result);
      // The key makes a retry return the same message; the vault sends one a day per chat and
      // none once the message has an answer.
      if (result._tag === "Failure") {
        if (result.failure.unavailable) continue;
        yield* Effect.logInfo("telegram holding reply refused", { error: result.failure.message });
        yield* giveUp(row);
        continue;
      }
      const sent = result.success;
      if (sent.messageId !== null)
        yield* sql`UPDATE bot_replies SET holding_at = ${iso(at)} WHERE id = ${row.id}`;
      else {
        // A send that may have landed is asked again: the key makes a retry safe.
        const retryAt =
          sent.outcome === "unconfirmed"
            ? at + RETRY_SENDING_MS
            : retryWithin(sent, at, Date.parse(row.windowEndsAt));
        if (retryAt === null) yield* giveUp(row);
        else yield* sql`UPDATE bot_replies SET fallback_at = ${iso(retryAt)} WHERE id = ${row.id}`;
      }
    }
  });

  return Replies.of({
    create: Effect.fn("Replies.create")(function* (reply) {
      const created = yield* reload(yield* insert(reply, "user"));
      yield* push(reply.botThreadId, `Reply ready for ${reply.chatTitle}`);
      yield* syncCards;
      return created;
    }),
    auto: Effect.fn("Replies.auto")(function* (reply) {
      const id = yield* insert(reply, "auto");
      const row = yield* byId(id);
      if (row !== undefined) yield* deliver(row, row.draft).pipe(failed);
      yield* syncCards;
      return yield* reload(id);
    }),
    autopilot,
    chatFacts: Effect.fn("Replies.chatFacts")(function* (botThreadId, chatId) {
      const since = iso((yield* now) - 24 * 3_600_000);
      const rows = yield* sql<{
        readonly answered: number;
        readonly ownerAt: string | null;
        readonly autoToday: number;
      }>`
        SELECT
          EXISTS (SELECT 1 FROM tg_messages WHERE bot_thread_id = ${botThreadId}
              AND chat_id = ${chatId} AND sender = 'owner')
            OR EXISTS (SELECT 1 FROM bot_replies WHERE bot_thread_id = ${botThreadId}
              AND chat_id = ${chatId} AND status = 'sent' AND actor = 'user') AS answered,
          (SELECT MAX(at) FROM tg_messages WHERE bot_thread_id = ${botThreadId}
            AND chat_id = ${chatId} AND sender = 'owner') AS "ownerAt",
          (SELECT COUNT(*) FROM bot_replies WHERE bot_thread_id = ${botThreadId}
            AND chat_id = ${chatId} AND actor = 'auto' AND status = 'sent'
            AND decided_at >= ${since}) AS "autoToday"
      `.pipe(failed);
      const row = rows[0];
      return {
        answeredBefore: row?.answered === 1,
        ownerAt: row?.ownerAt ? Date.parse(row.ownerAt) : null,
        autoToday: row?.autoToday ?? 0,
      };
    }),
    autopilotDay: Effect.fn("Replies.autopilotDay")(function* (accountKey, since) {
      const rows = yield* sql<{
        readonly chatTitle: string;
        readonly actor: string;
        readonly status: string;
        readonly held: TgHeldReason | null;
      }>`
        SELECT chat_title AS "chatTitle", actor, status, held FROM bot_replies
        WHERE account_key = ${accountKey} AND created_at >= ${since}
          AND (held IS NOT NULL OR actor = 'auto')
        ORDER BY created_at
      `.pipe(failed);
      const heldCards = rows.flatMap((row) =>
        row.held === null ? [] : [{ chatTitle: row.chatTitle, held: row.held }],
      );
      return {
        sent: rows.filter((row) => row.actor === "auto" && row.status === "sent").length,
        held: heldCards.length,
        offline: heldCards.filter((card) => card.held === "offline").length,
        heldCards,
      } satisfies AutopilotDay;
    }),
    list: Effect.fn("Replies.list")(function* (botThreadId) {
      const since = iso((yield* now) - 24 * 3_600_000);
      const rows = yield* sql<ReplyRow>`
        SELECT ${columns} FROM bot_replies
        WHERE bot_thread_id = ${botThreadId}
          AND (status IN ('pending', 'sending') OR created_at >= ${since})
        ORDER BY status = 'pending' DESC, created_at DESC
        LIMIT 30
      `.pipe(failed);
      return rows.map(view);
    }),
    decide: Effect.fn("Replies.decide")((input) =>
      decideOnce(input).pipe(Effect.ensuring(syncCards)),
    ),
    supersede,
    tick: Effect.gen(function* () {
      const at = yield* now;
      yield* sql`
        UPDATE bot_replies SET status = 'lapsed', decided_at = ${iso(at)}
        WHERE status = 'pending' AND window_ends_at <= ${iso(at)}
      `;
      // A send the vault did not answer, or an autopilot send waiting out the spacing.
      const stuck = yield* sql<ReplyRow>`
        SELECT ${columns} FROM bot_replies
        WHERE status = 'sending' AND (retry_at <= ${iso(at)}
          OR (retry_at IS NULL AND decided_at <= ${iso(at - RETRY_SENDING_MS)}))
      `;
      for (const row of stuck) {
        if (row.windowEndsAt <= iso(at)) {
          yield* sql`
            UPDATE bot_replies SET status = 'failed', error = ${NO_ANSWER},
              may_have_sent = MAX(may_have_sent, retry_at IS NULL)
            WHERE id = ${row.id} AND status = 'sending'
          `;
          continue;
        }
        // Without a time to retry at, the server ended before it heard how the send went.
        yield* sql`
          UPDATE bot_replies SET decided_at = ${iso(at)}, retry_at = NULL,
            may_have_sent = MAX(may_have_sent, retry_at IS NULL)
          WHERE id = ${row.id}
        `;
        yield* deliver(row, row.sentText ?? row.draft);
        // Her tap finished in the background: the notice makes her open card read it again.
        if (row.actor !== "user") continue;
        const done = yield* reload(row.id);
        if (done.status !== "sending")
          yield* push(
            row.botThreadId,
            done.status === "sent"
              ? `Reply sent to ${row.chatTitle}`
              : done.endUnknown
                ? `It is not known whether the reply to ${row.chatTitle} went out`
                : `Reply to ${row.chatTitle} did not go out`,
            true,
          );
      }
      yield* holdingReplies(at);
      yield* syncCards;
    }).pipe(
      Effect.catchCause((cause) => Effect.logWarning("telegram replies tick failed", { cause })),
    ),
    attach: Effect.fn("Replies.attach")(function* (target) {
      sink = target;
      yield* syncCards;
    }),
    tap: Effect.fn("Replies.tap")(function* (data) {
      const [id, action, nonce] = data.slice(CARD_PREFIX.length).split(":");
      const row =
        id === undefined ? undefined : yield* byId(id).pipe(Effect.orElseSucceed(() => undefined));
      if (row === undefined) return undefined;
      const language = yield* languageOf(row.botThreadId);
      // A nonce from before her last edit: that card showed a different text.
      if (nonce !== row.nonce) return CARD.stale[language];
      if (action === "e") return CARD.editHint[language];
      if (action !== "s" && action !== "i") return undefined;
      return yield* decideOnce({
        id: row.id,
        action: action === "s" ? "send" : "skip",
        text: row.draft,
      }).pipe(
        Effect.ensuring(syncCards),
        Effect.as(undefined),
        Effect.catch(({ message }) =>
          Effect.succeed(message === CARD_WITHDRAWN ? RunCards.WITHDRAWN[language] : message),
        ),
      );
    }),
    notice: Effect.fn("Replies.notice")(function* (text, buttons) {
      if (sink === undefined) return;
      yield* sink.send(clip(text, TG_REPLY_MAX_LENGTH), buttons).pipe(Effect.ignore({ log: true }));
    }),
    revise: Effect.fn("Replies.revise")(function* (cardMessageId, text) {
      const revised = yield* sql<{ readonly id: string }>`
        UPDATE bot_replies SET draft = ${clip(text.trim(), TG_REPLY_MAX_LENGTH)}, revised = 1,
          nonce = lower(hex(randomblob(4)))
        WHERE card_message_id = ${cardMessageId} AND status = 'pending'
        RETURNING id
      `.pipe(Effect.orElseSucceed(() => []));
      if (revised.length === 0) return false;
      yield* syncCards;
      return true;
    }),
  });
});

export const layer = Layer.effect(Replies, make);

/** Cards in the owner's BotFather chat: taps and replies to a card come back to `Replies`. */
export const telegramCards = Layer.effectDiscard(
  Effect.gen(function* () {
    const telegram = yield* Telegram;
    const replies = yield* Replies;
    yield* telegram.onCards({ prefix: CARD_PREFIX, tap: replies.tap, replied: replies.revise });
    yield* replies.attach({ send: telegram.sendCard, edit: telegram.editCard });
  }),
);
