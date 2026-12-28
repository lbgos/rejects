import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`ALTER TABLE bot_replies ADD COLUMN opened_by_thread TEXT`;
  yield* sql`ALTER TABLE bot_replies ADD COLUMN opened_by_run TEXT`;
});
