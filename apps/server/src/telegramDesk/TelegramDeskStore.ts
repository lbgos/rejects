/** Chats bound to bots and the messages the vault delivered from them. No bot tool reads these yet. */
import type { TgChatKind, TgMode } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import type { TgEvent, TgMessageRow, TgVaultChat, TgWaitResult } from "../vault/telegram/wire.ts";

/** Supergroups and channels number messages once for every member; other chats per account. */
export const sharedMessageIds = (chatId: number) => chatId <= -1_000_000_000_000;

const RETENTION_ROWS = 3_000;
export const RETENTION_DAYS = 180;

export interface ChatRow {
  readonly botThreadId: string;
  readonly chatId: number;
  readonly accountKey: string;
  readonly kind: TgChatKind;
  readonly title: string;
  readonly mode: TgMode;
  readonly lastMessageId: number;
  readonly backfillBefore: string | null;
  readonly backfillDone: number;
  readonly reconcile: number;
  readonly syncedAt: string | null;
}

export interface StoredMessage {
  readonly messageId: number;
  readonly at: string;
  readonly from: TgMessageRow["from"];
  readonly senderName: string;
  readonly text: string;
  readonly media: string | null;
  readonly replyTo: number | null;
  readonly mentioned: boolean;
}

export interface Cursor {
  readonly stream: string;
  readonly next: number;
}

export interface ChatStats {
  readonly stored: number;
  readonly oldestAt: string | null;
}

export class TelegramDeskStore extends Context.Service<
  TelegramDeskStore,
  {
    readonly chats: Effect.Effect<ReadonlyArray<ChatRow>, SqlError.SqlError>;
    /** Makes the rows match the vault's bound chats. A chat that changed account restarts its cursor where ids are per account. */
    readonly syncChats: (
      chats: ReadonlyArray<TgVaultChat>,
      now: string,
    ) => Effect.Effect<void, SqlError.SqlError>;
    readonly cursor: Effect.Effect<Option.Option<Cursor>, SqlError.SqlError>;
    /** Stores one `/tg/wait` answer and its cursor in one transaction. Returns the chats that spoke. */
    readonly applyWait: (
      result: TgWaitResult,
      previous: Option.Option<Cursor>,
      now: string,
    ) => Effect.Effect<ReadonlyArray<ChatRow>, SqlError.SqlError>;
    readonly storePage: (
      chat: ChatRow,
      messages: ReadonlyArray<TgMessageRow>,
      now: string,
    ) => Effect.Effect<void, SqlError.SqlError>;
    readonly setBackfill: (
      chat: ChatRow,
      before: number | null,
      done: boolean,
    ) => Effect.Effect<void, SqlError.SqlError>;
    readonly setReconcile: (
      chats: ReadonlyArray<ChatRow>,
      reconcile: boolean,
    ) => Effect.Effect<void, SqlError.SqlError>;
    readonly stats: Effect.Effect<ReadonlyMap<string, ChatStats>, SqlError.SqlError>;
    readonly count: (chat: ChatRow) => Effect.Effect<number, SqlError.SqlError>;
    /** The newest message time this bot stored from the chat through other accounts. */
    readonly floorAt: (chat: ChatRow) => Effect.Effect<string | null, SqlError.SqlError>;
    readonly prune: (before: string) => Effect.Effect<void, SqlError.SqlError>;
    /** The chat's newest messages for this bot, oldest first. */
    readonly recent: (
      chat: ChatRow,
      limit: number,
    ) => Effect.Effect<ReadonlyArray<StoredMessage>, SqlError.SqlError>;
  }
>()("t3/telegramDesk/TelegramDeskStore") {}

export const chatKey = (botThreadId: string, chatId: number) => `${botThreadId}:${chatId}`;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const chats = sql<ChatRow>`
    SELECT bot_thread_id AS "botThreadId", chat_id AS "chatId", account_key AS "accountKey",
      kind, title, mode, last_message_id AS "lastMessageId", backfill_before AS "backfillBefore",
      backfill_done AS "backfillDone", reconcile, synced_at AS "syncedAt"
    FROM tg_chats ORDER BY bound_at, chat_id
  `;

  const upsertMessage = (chat: ChatRow, message: TgMessageRow) => sql`
    INSERT INTO tg_messages (
      account_key, chat_id, message_id, bot_thread_id, at, sender, sender_id, sender_name, text,
      media, reply_to, mentioned, forwarded
    ) VALUES (
      ${chat.accountKey}, ${chat.chatId}, ${message.messageId}, ${chat.botThreadId}, ${message.at},
      ${message.from}, ${message.senderId}, ${message.senderName}, ${message.text},
      ${message.media}, ${message.replyTo}, ${message.mentioned ? 1 : 0},
      ${message.forwarded ? 1 : 0}
    )
    ON CONFLICT (account_key, chat_id, message_id, bot_thread_id) DO UPDATE SET
      text = excluded.text, media = excluded.media, sender_name = excluded.sender_name,
      mentioned = excluded.mentioned, forwarded = excluded.forwarded
  `;

  const advance = (chat: ChatRow, messageId: number, now: string) => sql`
    UPDATE tg_chats SET last_message_id = MAX(last_message_id, ${messageId}), synced_at = ${now}
    WHERE bot_thread_id = ${chat.botThreadId} AND chat_id = ${chat.chatId}
  `;

  const boundRow = (accountKey: string, chatId: number) =>
    chats.pipe(
      Effect.map((rows) =>
        rows.find(
          (row) => row.accountKey === accountKey && row.chatId === chatId && row.mode !== "off",
        ),
      ),
    );

  // Untraced: one call per delivered event, inside the pump's traced transaction.
  const applyEvent = Effect.fnUntraced(function* (event: TgEvent, now: string) {
    if (event.type === "account") {
      // Back from a pause or a new login: nothing was buffered meanwhile, so read the gap.
      if (event.status === "connected")
        yield* sql`
          UPDATE tg_chats SET reconcile = 1
          WHERE account_key = ${event.accountKey} AND mode != 'off'
        `;
      return undefined;
    }
    if (event.type === "deleted") {
      if (event.messageIds.length === 0) return undefined;
      yield* event.chatId === null
        ? sql`
              UPDATE tg_messages SET deleted = 1
              WHERE account_key = ${event.accountKey} AND chat_id > -1000000000000
                AND message_id IN ${sql.in(event.messageIds)}
            `
        : sql`
              UPDATE tg_messages SET deleted = 1
              WHERE account_key = ${event.accountKey} AND chat_id = ${event.chatId}
                AND message_id IN ${sql.in(event.messageIds)}
            `;
      return undefined;
    }
    const chat = yield* boundRow(event.accountKey, event.chatId);
    if (chat === undefined) return undefined;
    yield* upsertMessage(chat, event);
    yield* advance(chat, event.messageId, now);
    return chat;
  });

  return TelegramDeskStore.of({
    chats,
    recent: Effect.fn("TelegramDeskStore.recent")((chat, limit) =>
      sql<Omit<StoredMessage, "mentioned"> & { readonly mentioned: number }>`
        SELECT message_id AS "messageId", at, sender AS "from", sender_name AS "senderName", text,
          media, reply_to AS "replyTo", mentioned
        FROM tg_messages
        WHERE bot_thread_id = ${chat.botThreadId} AND chat_id = ${chat.chatId}
          AND account_key = ${chat.accountKey} AND deleted = 0
        ORDER BY at DESC, message_id DESC
        LIMIT ${limit}
      `.pipe(
        Effect.map((rows) =>
          rows.map((row) => ({ ...row, mentioned: row.mentioned === 1 })).toReversed(),
        ),
      ),
    ),
    syncChats: Effect.fn("TelegramDeskStore.syncChats")((bound, now) =>
      sql.withTransaction(
        Effect.gen(function* () {
          const rows = yield* chats;
          const wanted = new Set(bound.map((chat) => chatKey(chat.botThreadId, chat.chatId)));
          for (const chat of bound) {
            const row = rows.find(
              (r) => r.botThreadId === chat.botThreadId && r.chatId === chat.chatId,
            );
            if (row === undefined) {
              yield* sql`
                INSERT INTO tg_chats (bot_thread_id, chat_id, account_key, kind, title, mode, bound_at)
                VALUES (${chat.botThreadId}, ${chat.chatId}, ${chat.accountKey}, ${chat.kind},
                  ${chat.title}, ${chat.mode}, ${now})
              `;
              continue;
            }
            const moved = row.accountKey !== chat.accountKey;
            if (
              !moved &&
              row.kind === chat.kind &&
              row.title === chat.title &&
              row.mode === chat.mode
            )
              continue;
            yield* sql`
              UPDATE tg_chats SET account_key = ${chat.accountKey}, kind = ${chat.kind},
                title = ${chat.title}, mode = ${chat.mode},
                reconcile = CASE WHEN mode = 'off' THEN 1 ELSE reconcile END
              WHERE bot_thread_id = ${chat.botThreadId} AND chat_id = ${chat.chatId}
            `;
            // The new account numbers these messages its own way: backfill again down to what
            // the old account stored, and let live messages set the cursor.
            if (moved && !sharedMessageIds(chat.chatId))
              yield* sql`
                UPDATE tg_chats SET last_message_id = 0, backfill_before = NULL, backfill_done = 0,
                  reconcile = 0
                WHERE bot_thread_id = ${chat.botThreadId} AND chat_id = ${chat.chatId}
              `;
          }
          for (const row of rows)
            if (row.mode !== "off" && !wanted.has(chatKey(row.botThreadId, row.chatId)))
              yield* sql`
                UPDATE tg_chats SET mode = 'off'
                WHERE bot_thread_id = ${row.botThreadId} AND chat_id = ${row.chatId}
              `;
        }),
      ),
    ),
    cursor: sql<Cursor>`SELECT stream, next FROM tg_stream WHERE id = 1`.pipe(
      Effect.map((rows) => Option.fromNullishOr(rows[0])),
    ),
    applyWait: Effect.fn("TelegramDeskStore.applyWait")((result, previous, now) =>
      sql.withTransaction(
        Effect.gen(function* () {
          const spoke: Array<ChatRow> = [];
          for (const event of result.events) {
            const chat = yield* applyEvent(event, now);
            if (chat !== undefined) spoke.push(chat);
          }
          // A new stream means the vault restarted; a jump in seq means its buffer overflowed.
          // Either way Telegram's history fills the gap.
          if (Option.isSome(previous)) {
            const first = result.events[0]?.seq ?? result.next + 1;
            const lost = previous.value.stream !== result.stream || first > previous.value.next + 1;
            if (lost) yield* sql`UPDATE tg_chats SET reconcile = 1 WHERE mode != 'off'`;
          }
          yield* sql`
            INSERT INTO tg_stream (id, stream, next) VALUES (1, ${result.stream}, ${result.next})
            ON CONFLICT (id) DO UPDATE SET stream = excluded.stream, next = excluded.next
          `;
          return spoke;
        }),
      ),
    ),
    storePage: Effect.fn("TelegramDeskStore.storePage")((chat, messages, now) =>
      sql.withTransaction(
        Effect.gen(function* () {
          for (const message of messages) yield* upsertMessage(chat, message);
          const newest = Math.max(0, ...messages.map((message) => message.messageId));
          yield* advance(chat, newest, now);
        }),
      ),
    ),
    setBackfill: Effect.fn("TelegramDeskStore.setBackfill")((chat, before, done) =>
      sql`
      UPDATE tg_chats SET backfill_before = ${before === null ? null : String(before)},
        backfill_done = ${done ? 1 : 0}
      WHERE bot_thread_id = ${chat.botThreadId} AND chat_id = ${chat.chatId}
    `.pipe(Effect.asVoid),
    ),
    setReconcile: Effect.fn("TelegramDeskStore.setReconcile")((rows, reconcile) =>
      Effect.forEach(
        rows,
        (chat) => sql`
          UPDATE tg_chats SET reconcile = ${reconcile ? 1 : 0}
          WHERE bot_thread_id = ${chat.botThreadId} AND chat_id = ${chat.chatId}
        `,
        { discard: true },
      ),
    ),
    stats: sql<{
      readonly botThreadId: string;
      readonly chatId: number;
      readonly stored: number;
      readonly oldestAt: string | null;
    }>`
      SELECT bot_thread_id AS "botThreadId", chat_id AS "chatId", COUNT(*) AS stored,
        MIN(at) AS "oldestAt"
      FROM tg_messages WHERE deleted = 0 GROUP BY bot_thread_id, chat_id
    `.pipe(
      Effect.map(
        (rows) =>
          new Map(
            rows.map((row) => [
              chatKey(row.botThreadId, row.chatId),
              { stored: row.stored, oldestAt: row.oldestAt },
            ]),
          ),
      ),
    ),
    count: Effect.fn("TelegramDeskStore.count")((chat) =>
      sql<{ readonly n: number }>`
        SELECT COUNT(*) AS n FROM tg_messages
        WHERE bot_thread_id = ${chat.botThreadId} AND chat_id = ${chat.chatId}
      `.pipe(Effect.map((rows) => rows[0]?.n ?? 0)),
    ),
    floorAt: Effect.fn("TelegramDeskStore.floorAt")((chat) =>
      sql<{ readonly at: string | null }>`
        SELECT MAX(at) AS at FROM tg_messages
        WHERE bot_thread_id = ${chat.botThreadId} AND chat_id = ${chat.chatId}
          AND account_key != ${chat.accountKey}
      `.pipe(Effect.map((rows) => rows[0]?.at ?? null)),
    ),
    prune: Effect.fn("TelegramDeskStore.prune")((before) =>
      sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`DELETE FROM tg_messages WHERE at < ${before}`;
          yield* sql`
            DELETE FROM tg_messages WHERE rowid IN (
              SELECT rowid FROM (
                SELECT rowid, ROW_NUMBER() OVER (
                  PARTITION BY bot_thread_id, chat_id ORDER BY at DESC, message_id DESC
                ) AS n FROM tg_messages
              ) WHERE n > ${RETENTION_ROWS}
            )
          `;
        }),
      ),
    ),
  });
});

export const layer = Layer.effect(TelegramDeskStore, make);
