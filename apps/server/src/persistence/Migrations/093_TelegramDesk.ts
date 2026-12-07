import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // The vault decides modes; `mode` here is its cache. A chat rebound to another bot gets a new
  // row and its own copy of the messages; the old bot keeps what it had.
  yield* sql`
    CREATE TABLE tg_chats (
      bot_thread_id TEXT NOT NULL,
      chat_id INTEGER NOT NULL,
      account_key TEXT NOT NULL,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      mode TEXT NOT NULL,
      last_message_id INTEGER NOT NULL DEFAULT 0,
      backfill_before TEXT,
      backfill_done INTEGER NOT NULL DEFAULT 0,
      reconcile INTEGER NOT NULL DEFAULT 0,
      synced_at TEXT,
      bound_at TEXT NOT NULL,
      PRIMARY KEY (bot_thread_id, chat_id)
    )
  `;
  yield* sql`
    CREATE TABLE tg_messages (
      account_key TEXT NOT NULL,
      chat_id INTEGER NOT NULL,
      message_id INTEGER NOT NULL,
      bot_thread_id TEXT NOT NULL,
      at TEXT NOT NULL,
      sender TEXT NOT NULL,
      sender_id INTEGER NOT NULL,
      sender_name TEXT NOT NULL,
      text TEXT NOT NULL,
      media TEXT,
      reply_to INTEGER,
      mentioned INTEGER NOT NULL,
      deleted INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (account_key, chat_id, message_id, bot_thread_id)
    )
  `;
  yield* sql`CREATE INDEX tg_messages_chat ON tg_messages (bot_thread_id, chat_id, at)`;
  yield* sql`
    CREATE TABLE tg_stream (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      stream TEXT NOT NULL,
      next INTEGER NOT NULL
    )
  `;
});
