import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // A reply the bot drafted for a parent. `account_key` is the account that must send it; a move
  // supersedes it. `id` is also the vault's send key, so a retried send goes out once. `revised`
  // marks a draft the owner rewrote by replying to its Telegram card; `card_state` is what that
  // card shows now, so a change the card missed is caught up later.
  yield* sql`
    CREATE TABLE bot_replies (
      id TEXT PRIMARY KEY,
      bot_thread_id TEXT NOT NULL,
      account_key TEXT NOT NULL,
      chat_id INTEGER NOT NULL,
      chat_title TEXT NOT NULL,
      chat_kind TEXT NOT NULL,
      reply_to INTEGER NOT NULL,
      excerpt TEXT NOT NULL,
      draft TEXT NOT NULL,
      topic TEXT NOT NULL,
      why TEXT NOT NULL,
      status TEXT NOT NULL,
      nonce TEXT NOT NULL,
      card_message_id INTEGER,
      card_state TEXT,
      sent_text TEXT,
      edited INTEGER NOT NULL DEFAULT 0,
      revised INTEGER NOT NULL DEFAULT 0,
      sent_message_id INTEGER,
      error TEXT,
      retry_at TEXT,
      created_at TEXT NOT NULL,
      window_ends_at TEXT NOT NULL,
      decided_at TEXT
    )
  `;
  yield* sql`CREATE INDEX bot_replies_bot ON bot_replies (bot_thread_id, created_at)`;
  yield* sql`
    CREATE UNIQUE INDEX bot_replies_pending ON bot_replies (bot_thread_id, chat_id)
    WHERE status = 'pending'
  `;
});
