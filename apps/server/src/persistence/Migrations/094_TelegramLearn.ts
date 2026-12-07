import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // A forwarded message is someone else's text, even when the owner sent it. Rows stored before
  // this stay NULL: unknown, so the learning pass never takes them as the owner's words.
  yield* sql`ALTER TABLE tg_messages ADD COLUMN forwarded INTEGER`;

  // Nothing here is a memory note: a row becomes one only on the owner's Accept. A rejected row
  // keeps its hash so the nightly pass never offers it again.
  yield* sql`
    CREATE TABLE bot_note_proposals (
      id TEXT PRIMARY KEY,
      bot_thread_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      text TEXT NOT NULL,
      question TEXT NOT NULL,
      chat_id INTEGER NOT NULL,
      message_id INTEGER NOT NULL,
      quote TEXT NOT NULL,
      at TEXT NOT NULL,
      hash TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      decided_at TEXT,
      note_id TEXT
    )
  `;
  yield* sql`CREATE INDEX bot_note_proposals_bot ON bot_note_proposals (bot_thread_id, status)`;

  // Per bot: the learning pass read owner messages up to (learned_at, learned_chat,
  // learned_message), its reading order; `digest_day` is the last day the morning digest went out.
  yield* sql`
    CREATE TABLE tg_learn (
      bot_thread_id TEXT PRIMARY KEY,
      learned_at TEXT,
      learned_chat INTEGER,
      learned_message INTEGER,
      digest_day TEXT
    )
  `;

  // Append-only; a later row for the same subject and day wins in reads.
  yield* sql`
    CREATE TABLE bot_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bot_thread_id TEXT NOT NULL,
      list TEXT NOT NULL,
      day TEXT NOT NULL,
      subject TEXT NOT NULL,
      kind TEXT NOT NULL,
      note TEXT NOT NULL,
      chat_id INTEGER,
      message_id INTEGER,
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`CREATE INDEX bot_records_day ON bot_records (bot_thread_id, list, day)`;
});
