import type { ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** An unused page closes after this. Camoufox on the tools host has the same limit. */
export const PAGE_IDLE_MINUTES = 10;
const AWAITED_HOURS = 2;

/**
 * Whether the bot's open page must outlive the idle close: a one-off the user asked for is due
 * within two hours. Its wake then has one idle spell from its start to reach the page.
 */
export const pageAwaited = Effect.fn("BotPage.awaited")(
  function* (botThreadId: ThreadId) {
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const spellAgo = DateTime.formatIso(DateTime.subtract(now, { minutes: PAGE_IDLE_MINUTES }));
    const soon = DateTime.formatIso(DateTime.add(now, { hours: AWAITED_HOURS }));
    const rows = yield* sql`
      SELECT 1 FROM scheduled_tasks
      WHERE thread_id = ${botThreadId} AND by_user = 1
        AND json_extract(schedule_json, '$.type') = 'once'
        AND ((enabled = 1 AND next_run_at BETWEEN ${spellAgo} AND ${soon})
          OR last_run_at > ${spellAgo})
      LIMIT 1
    `;
    return rows.length > 0;
  },
  Effect.tapError((cause) => Effect.logWarning("Could not read a bot's schedules", { cause })),
  Effect.orElseSucceed(() => false),
);
