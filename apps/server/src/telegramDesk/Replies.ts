/**
 * Replies the bot drafted for parents. A card waits until the owner decides; only `decide` makes
 * the vault send, once, from the account that holds the chat, with exactly the text she saw or
 * wrote. A move, her own answer in the chat or a newer burst closes a card.
 */
import {
  TG_REPLY_MAX_LENGTH,
  type TgReply,
  type TgReplyStatus,
  type ThreadId,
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
import { type ChatLanguage, chatLanguageOf } from "../bots/language.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import { type CardButton, Telegram, type TelegramError } from "../telegram/Telegram.ts";
import { VaultClient } from "../connections/VaultClient.ts";
import { TgSendResult } from "../vault/telegram/wire.ts";
import { plainWhy } from "./extract.ts";
import { TelegramDeskStore } from "./TelegramDeskStore.ts";

export class RepliesError extends Schema.TaggedError<RepliesError>()("RepliesError", {
  message: Schema.String,
}) {}

/** A card stays open this long after the parent's message, the vault's 48 h limit for a reply. */
const WINDOW_MS = 48 * 3_600_000;
/** A send the vault did not answer is asked again with the same key after this. */
const RETRY_SENDING_MS = 60_000;
const EXCERPT_CHARS = 300;
const SEND_TIMEOUT_MS = 40_000;
/** How long the account shows typing before a reply: 2 s plus 50 ms a character, at most 12 s. */
const typingMs = (text: string) => Math.min(12_000, 2_000 + 50 * text.length);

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

export class Replies extends Context.Service<
  Replies,
  {
    /** A new card; it closes the chat's pending one. */
    readonly create: (reply: NewReply) => Effect.Effect<TgReply, RepliesError>;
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
  readonly retryAt: string | null;
  readonly createdAt: string;
  readonly decidedAt: string | null;
  readonly windowEndsAt: string;
}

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
  retryAt: row.retryAt,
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

/** The card in the owner's BotFather chat: the chat, the parent's words, the draft, its state. */
const cardText = (reply: TgReply, language: ChatLanguage): string => {
  const state =
    reply.status === "pending"
      ? reply.error
      : reply.status === "failed"
        ? `${CARD.failed[language]}: ${reply.error ?? ""}`
        : reply.status === "sent" && reply.error !== null
          ? `${CARD.sent[language]}. ${reply.error}`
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
    card_state AS "cardState", error, retry_at AS "retryAt",
    created_at AS "createdAt", decided_at AS "decidedAt", window_ends_at AS "windowEndsAt"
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

  const push = (botThreadId: string, text: string) =>
    Option.isNone(notifications)
      ? Effect.void
      : notifications.value
          .notify(botThreadId as ThreadId, text, { inChat: true })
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
          actor: "user",
          delayMs: typingMs(text),
          key: row.id,
        },
        TgSendResult,
        { timeoutMs: SEND_TIMEOUT_MS },
      )
      .pipe(Effect.result);
    const at = iso(yield* now);
    if (result._tag === "Failure") {
      // The vault may have sent before the answer was lost: the row stays `sending` and the
      // next tick asks again with the same key, which the vault answers without a second send.
      if (result.failure.unavailable) return;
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
    // A ceiling, Telegram's wait or an unconfirmed send: the card opens again unless a newer one
    // took the chat. After an unconfirmed send she looks first; a landed one reads as answered.
    const retryAt =
      sent.outcome === "unconfirmed" ? null : iso(Date.parse(at) + (sent.retryAfter ?? 60) * 1000);
    const error =
      sent.outcome === "unconfirmed"
        ? "Telegram did not confirm the send. Sending again never posts a second copy."
        : sent.peerFlood
          ? "Telegram limited this account's messages for a day."
          : "Telegram's limits hold this reply for now.";
    const newer = yield* sql<{ readonly id: string }>`
      SELECT id FROM bot_replies
      WHERE bot_thread_id = ${row.botThreadId} AND chat_id = ${row.chatId} AND status = 'pending'
    `;
    yield* sql`
      UPDATE bot_replies SET status = ${newer.length > 0 ? "superseded" : "pending"},
        error = ${error}, retry_at = ${retryAt}, sent_text = NULL
      WHERE id = ${row.id} AND status = 'sending'
    `;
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

  const decideOnce = Effect.fn("Replies.decideOnce")(function* (input: {
    readonly id: string;
    readonly action: "send" | "skip";
    readonly text?: string | undefined;
    readonly version?: string | undefined;
  }) {
    const row = yield* byId(input.id);
    if (row === undefined) return yield* fail("That reply is gone.");
    const at = iso(yield* now);
    const closed = (status: TgReplyStatus) =>
      status === "superseded"
        ? "This card is closed: a newer message, your own answer or a move replaced it."
        : "This reply was already decided.";
    if (row.status !== "pending") return yield* fail(closed(row.status));
    if (input.version !== undefined && input.version !== row.nonce)
      return yield* fail("This reply changed in Telegram. Check the new text and send again.");
    if (input.action === "skip") {
      const done = yield* sql<{ readonly id: string }>`
        UPDATE bot_replies SET status = 'skipped', decided_at = ${at}
        WHERE id = ${row.id} AND status = 'pending'
        RETURNING id
      `.pipe(failed);
      if (done.length === 0) return yield* fail("This reply was already decided.");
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
        retry_at = NULL, decided_at = ${at}
      WHERE id = ${row.id} AND status = 'pending'
      RETURNING id
    `.pipe(failed);
    if (claimed.length === 0) return yield* fail("This reply was already decided.");
    yield* deliver(row, text).pipe(failed);
    return yield* reload(row.id);
  });

  return Replies.of({
    create: Effect.fn("Replies.create")(function* (reply) {
      const at = yield* now;
      const ends = iso(Date.parse(reply.at) + WINDOW_MS);
      const rows = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`
              UPDATE bot_replies SET status = 'superseded', decided_at = ${iso(at)}
              WHERE bot_thread_id = ${reply.botThreadId} AND chat_id = ${reply.chatId}
                AND status = 'pending'
            `;
            return yield* sql<{ readonly id: string }>`
              INSERT INTO bot_replies (id, bot_thread_id, account_key, chat_id, chat_title,
                chat_kind, reply_to, excerpt, draft, topic, why, status, nonce, created_at,
                window_ends_at)
              VALUES ('r' || lower(hex(randomblob(8))), ${reply.botThreadId}, ${reply.accountKey},
                ${reply.chatId}, ${reply.chatTitle}, ${reply.chatKind}, ${reply.replyTo},
                ${clip(reply.excerpt, EXCERPT_CHARS)}, ${clip(reply.draft, TG_REPLY_MAX_LENGTH)},
                ${reply.topic}, ${clip(plainWhy(reply.why), 200)}, 'pending', lower(hex(randomblob(4))),
                ${iso(at)}, ${ends})
              RETURNING id
            `;
          }),
        )
        .pipe(failed);
      const created = yield* reload(rows[0]!.id);
      yield* push(reply.botThreadId, `Reply ready for ${reply.chatTitle}`);
      yield* syncCards;
      return created;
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
      const stuck = yield* sql<ReplyRow>`
        SELECT ${columns} FROM bot_replies
        WHERE status = 'sending' AND decided_at <= ${iso(at - RETRY_SENDING_MS)}
      `;
      for (const row of stuck) {
        if (row.windowEndsAt <= iso(at)) {
          yield* sql`
            UPDATE bot_replies SET status = 'failed', error = 'The vault did not answer in time.'
            WHERE id = ${row.id} AND status = 'sending'
          `;
          continue;
        }
        yield* sql`UPDATE bot_replies SET decided_at = ${iso(at)} WHERE id = ${row.id}`;
        yield* deliver(row, row.sentText ?? row.draft);
      }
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
        Effect.catch((error) => Effect.succeed(error.message)),
      );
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
