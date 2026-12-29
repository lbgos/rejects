import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** Whether one of a reply's sends may have landed although Telegram never said so. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`ALTER TABLE bot_replies ADD COLUMN may_have_sent INTEGER NOT NULL DEFAULT 0`;
  yield* sql`
    UPDATE bot_replies SET may_have_sent = 1
    WHERE status <> 'sent' AND error IN (
      'The vault did not answer in time.',
      'Telegram did not confirm the send. Sending again never posts a second copy.'
    )
  `;
});
