import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // `actor` is who sent the reply, `user` or `auto`. `held` is why autopilot left a reply in an
  // Auto chat to the owner; `fallback_at` is when the owner's holding reply goes to the parent if
  // nobody decided, and `holding_at` when it was tried, so it is tried once.
  yield* sql`ALTER TABLE bot_replies ADD COLUMN actor TEXT NOT NULL DEFAULT 'user'`;
  yield* sql`ALTER TABLE bot_replies ADD COLUMN held TEXT`;
  yield* sql`ALTER TABLE bot_replies ADD COLUMN fallback_at TEXT`;
  yield* sql`ALTER TABLE bot_replies ADD COLUMN holding_at TEXT`;
});
