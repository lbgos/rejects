/**
 * Proposals the nightly pass learned from the owner's Telegram answers. They stay here until the
 * owner decides; only Accept writes a memory note, as the user's own note.
 */
import {
  BOT_MEMORY_NOTES_MAX,
  type BotMemory,
  MEMORY_NOTE_MAX_LENGTH,
  type ModelSelection,
  type NoteProposal,
  type NoteProposalKind,
  noteId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as Memory from "../bots/BotMemoryStore.ts";
import * as ServerConfig from "../config.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import {
  checkProposals,
  LEARN_BATCH,
  LEARN_CALLS,
  LEARN_NOTES_MARGIN,
  LearnOutput,
  learnMessages,
  learnPrompt,
  type LearnRow,
} from "./learn.ts";

export class NoteProposalsError extends Schema.TaggedError<NoteProposalsError>()(
  "NoteProposalsError",
  { message: Schema.String },
) {}

export interface LearnResult {
  readonly proposed: number;
  readonly refused: number;
  readonly calls: number;
  readonly error?: string | undefined;
}

export class NoteProposals extends Context.Service<
  NoteProposals,
  {
    /** Bots with at least one chat in a mode other than off. */
    readonly boundBots: Effect.Effect<ReadonlyArray<ThreadId>>;
    readonly list: (
      botThreadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<NoteProposal>, NoteProposalsError>;
    readonly accept: (id: string, text?: string) => Effect.Effect<void, NoteProposalsError>;
    readonly reject: (id: string) => Effect.Effect<void, NoteProposalsError>;
    /** One bot's share of the nightly run: the owner's messages since its last run, in batches. */
    readonly learn: (input: {
      readonly bot: { readonly threadId: ThreadId; readonly name: string };
      readonly model: ModelSelection;
      readonly onUsage: (usage: {
        readonly input: number;
        readonly cached: number;
        readonly output: number;
      }) => void;
    }) => Effect.Effect<LearnResult>;
  }
>()("t3/telegramDesk/NoteProposals") {}

interface ProposalRow {
  readonly id: string;
  readonly botThreadId: ThreadId;
  readonly kind: NoteProposalKind;
  readonly text: string;
  readonly question: string;
  readonly chatId: number;
  readonly chatTitle: string | null;
  readonly messageId: number;
  readonly quote: string;
  readonly at: string;
  readonly status: string;
}

/** SQLite hands booleans back as 0 or 1; NULL marks a row stored before forwards were marked. */
type StoredLearnRow = Omit<LearnRow, "forwarded"> & { readonly forwarded: number | null };
const learnRow = (row: StoredLearnRow): LearnRow => ({ ...row, forwarded: row.forwarded !== 0 });

const REPLY_WINDOW_MS = 30 * 60_000;

interface LearnCursor {
  readonly at: string;
  readonly chatId: number;
  readonly messageId: number;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const memory = yield* Memory.BotMemoryStore;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const config = yield* ServerConfig.ServerConfig;
  const fail = (message: string) => new NoteProposalsError({ message });
  const failed = Effect.mapError(() => fail("Could not read or save Telegram proposals."));
  const nowIso = Clock.currentTimeMillis.pipe(
    Effect.map((ms) => DateTime.formatIso(DateTime.makeUnsafe(ms))),
  );

  const proposalRows = (where: {
    readonly botThreadId?: ThreadId;
    readonly id?: string;
  }) => sql<ProposalRow>`
    SELECT p.id, p.bot_thread_id AS "botThreadId", p.kind, p.text, p.question,
      p.chat_id AS "chatId", c.title AS "chatTitle", p.message_id AS "messageId", p.quote, p.at,
      p.status
    FROM bot_note_proposals p
    LEFT JOIN tg_chats c ON c.bot_thread_id = p.bot_thread_id AND c.chat_id = p.chat_id
    WHERE ${where.id === undefined ? sql`p.bot_thread_id = ${where.botThreadId ?? ""} AND p.status = 'pending'` : sql`p.id = ${where.id}`}
    ORDER BY p.kind = 'style' DESC, p.at, p.id
  `;

  const decide = (id: string, status: "accepted" | "rejected", noteId: string | null) =>
    nowIso.pipe(
      Effect.flatMap(
        (at) => sql`
          UPDATE bot_note_proposals SET status = ${status}, decided_at = ${at}, note_id = ${noteId}
          WHERE id = ${id} AND status = 'pending'
        `,
      ),
    );

  const pending = (id: string) =>
    proposalRows({ id }).pipe(
      failed,
      Effect.flatMap((rows) => {
        const row = rows[0];
        return row === undefined || row.status !== "pending"
          ? Effect.fail(fail("That proposal was already decided or no longer exists."))
          : Effect.succeed(row);
      }),
    );

  /** Owner messages after the cursor; one second can hold several, so the order is (at, chat, id). */
  const ownerRows = (botThreadId: ThreadId, since: LearnCursor) => sql<StoredLearnRow>`
    SELECT m.chat_id AS "chatId", c.title AS "chatTitle", c.kind AS "chatKind",
      m.message_id AS "messageId", m.at, m.sender, m.sender_name AS "senderName", m.text,
      m.reply_to AS "replyTo", m.forwarded
    FROM tg_messages m
    JOIN tg_chats c ON c.bot_thread_id = m.bot_thread_id AND c.chat_id = m.chat_id
    WHERE m.bot_thread_id = ${botThreadId} AND m.sender = 'owner' AND m.deleted = 0
      AND m.forwarded = 0 AND c.mode != 'off'
      AND (m.at, m.chat_id, m.message_id) > (${since.at}, ${since.chatId}, ${since.messageId})
    GROUP BY m.chat_id, m.message_id
    ORDER BY m.at, m.chat_id, m.message_id
    LIMIT ${LEARN_BATCH * LEARN_CALLS}
  `;

  /** The message each answer replies to: its reply link, else the last one from someone else within 30 minutes. */
  const contextRows = (
    botThreadId: ThreadId,
    batch: ReadonlyArray<LearnRow>,
  ): Effect.Effect<ReadonlyArray<LearnRow>, SqlError.SqlError> =>
    Effect.forEach(batch, (row) => {
      const from = DateTime.formatIso(DateTime.makeUnsafe(Date.parse(row.at) - REPLY_WINDOW_MS));
      return sql<StoredLearnRow>`
        SELECT m.chat_id AS "chatId", c.title AS "chatTitle", c.kind AS "chatKind",
          m.message_id AS "messageId", m.at, m.sender, m.sender_name AS "senderName", m.text,
          m.reply_to AS "replyTo", m.forwarded
        FROM tg_messages m
        JOIN tg_chats c ON c.bot_thread_id = m.bot_thread_id AND c.chat_id = m.chat_id
        WHERE m.bot_thread_id = ${botThreadId} AND m.chat_id = ${row.chatId}
          AND m.sender = 'them' AND m.deleted = 0 AND m.text != ''
          AND ${
            row.replyTo === null
              ? sql`m.at < ${row.at} AND m.at >= ${from}`
              : sql`m.message_id = ${row.replyTo}`
          }
        ORDER BY m.at DESC, m.message_id DESC
        LIMIT 1
      `;
    }).pipe(Effect.map((found) => found.flat().map(learnRow)));

  const learn = Effect.fn("NoteProposals.learn")(function* (input: {
    readonly bot: { readonly threadId: ThreadId; readonly name: string };
    readonly model: ModelSelection;
    readonly onUsage: (usage: {
      readonly input: number;
      readonly cached: number;
      readonly output: number;
    }) => void;
  }) {
    const botThreadId = input.bot.threadId;
    let proposed = 0;
    let refused = 0;
    let calls = 0;
    const stored = (yield* sql<{
      readonly at: string | null;
      readonly chatId: number | null;
      readonly messageId: number | null;
    }>`
      SELECT learned_at AS at, learned_chat AS "chatId", learned_message AS "messageId"
      FROM tg_learn WHERE bot_thread_id = ${botThreadId}
    `)[0];
    const since: LearnCursor = {
      at: stored?.at ?? "",
      chatId: stored?.chatId ?? 0,
      messageId: stored?.messageId ?? 0,
    };
    const rows = (yield* ownerRows(botThreadId, since)).map(learnRow);
    for (let start = 0; start < rows.length; start += LEARN_BATCH) {
      const batch = rows.slice(start, start + LEARN_BATCH);
      const notes: BotMemory = yield* memory.notes(botThreadId);
      const known = yield* sql<{
        readonly hash: string;
        readonly kind: string;
        readonly status: string;
      }>`
        SELECT hash, kind, status FROM bot_note_proposals WHERE bot_thread_id = ${botThreadId}
      `;
      const waiting = known.filter((row) => row.status === "pending").length;
      if (notes.length + waiting >= BOT_MEMORY_NOTES_MAX - LEARN_NOTES_MARGIN) break;
      const context = yield* contextRows(botThreadId, batch);
      const messages = learnMessages(batch, context);
      const last = batch.at(-1)!;
      const advance = sql`
        INSERT INTO tg_learn (bot_thread_id, learned_at, learned_chat, learned_message)
        VALUES (${botThreadId}, ${last.at}, ${last.chatId}, ${last.messageId})
        ON CONFLICT (bot_thread_id) DO UPDATE SET learned_at = excluded.learned_at,
          learned_chat = excluded.learned_chat, learned_message = excluded.learned_message
      `;
      if (messages.length === 0) {
        yield* advance;
        continue;
      }
      const style = !known.some(
        (row) => row.kind === "style" && (row.status === "pending" || row.status === "accepted"),
      );
      const now = yield* nowIso;
      calls += 1;
      const output = yield* textGeneration.generateStructured({
        modelSelection: input.model,
        prompt: learnPrompt({
          bot: input.bot.name,
          notes: notes.filter((note) => note.status === "fresh").map((note) => note.text),
          messages,
          style,
          now,
        }),
        outputSchema: LearnOutput,
        cwd: config.stateDir,
        operation: "bots.learnTelegram",
        onUsage: input.onUsage,
      });
      const checked = checkProposals({
        notes: output.notes,
        messages,
        known: new Set(known.map((row) => row.hash)),
        noteTexts: notes.map((note) => note.text),
        style,
        names: [...new Set([...batch, ...context].map((row) => row.senderName))],
      });
      refused += checked.refused.length;
      if (checked.refused.length > 0)
        yield* Effect.logInfo("telegram learning refused proposals", {
          bot: botThreadId,
          refused: checked.refused,
        });
      const room = BOT_MEMORY_NOTES_MAX - LEARN_NOTES_MARGIN - notes.length - waiting;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          for (const proposal of checked.kept.slice(0, Math.max(0, room))) {
            yield* sql`
              INSERT INTO bot_note_proposals (
                id, bot_thread_id, kind, text, question, chat_id, message_id, quote, at, hash,
                status, created_at
              ) VALUES (
                ${`p${noteId(proposal.text, `${botThreadId}:${proposal.message.id}`).slice(1)}`},
                ${botThreadId}, ${proposal.kind}, ${proposal.text}, ${proposal.question},
                ${proposal.message.chatId}, ${proposal.message.messageId}, ${proposal.quote},
                ${proposal.message.at}, ${proposal.hash}, 'pending', ${now}
              ) ON CONFLICT (id) DO NOTHING
            `;
            proposed += 1;
          }
          yield* advance;
        }),
      );
    }
    return { proposed, refused, calls } satisfies LearnResult;
  });

  return NoteProposals.of({
    boundBots: sql<{ readonly botThreadId: ThreadId }>`
      SELECT DISTINCT bot_thread_id AS "botThreadId" FROM tg_chats WHERE mode != 'off'
    `.pipe(
      Effect.map((rows) => rows.map((row) => row.botThreadId)),
      Effect.orElseSucceed((): ReadonlyArray<ThreadId> => []),
    ),
    list: Effect.fn("NoteProposals.list")((botThreadId) =>
      proposalRows({ botThreadId }).pipe(
        failed,
        Effect.map((rows) =>
          rows.map((row): NoteProposal => ({
            id: row.id,
            kind: row.kind,
            text: row.text,
            question: row.question,
            chatId: row.chatId,
            chatTitle: row.chatTitle ?? "",
            messageId: row.messageId,
            quote: row.quote,
            at: row.at,
          })),
        ),
      ),
    ),
    accept: Effect.fn("NoteProposals.accept")(function* (id, edited) {
      const row = yield* pending(id);
      const text = (edited ?? row.text).replaceAll(/\s+/g, " ").trim();
      if (text === "" || text.length > MEMORY_NOTE_MAX_LENGTH)
        return yield* fail("A note is 1 to 500 characters.");
      const at = yield* nowIso;
      let kept: string | undefined;
      // The owner's Accept is the user writing the note: the nightly check never rewrites it.
      yield* memory
        .edit(row.botThreadId, (notes) => {
          const same = notes.find((note) => note.text.toLowerCase() === text.toLowerCase());
          if (same !== undefined) {
            kept = same.id;
            return notes;
          }
          if (notes.length >= BOT_MEMORY_NOTES_MAX) return notes;
          kept = noteId(text, at);
          return [
            ...notes,
            {
              id: kept,
              text,
              status: "fresh",
              source: { by: "user", at, quote: row.quote },
              ...(row.kind === "style" ? { pinned: "user" as const } : {}),
            },
          ];
        })
        .pipe(Effect.mapError(() => fail("Could not save the note.")));
      if (kept === undefined) return yield* fail("Memory is full. Remove some notes first.");
      yield* decide(id, "accepted", kept).pipe(failed);
    }),
    reject: Effect.fn("NoteProposals.reject")(function* (id) {
      yield* pending(id);
      yield* decide(id, "rejected", null).pipe(failed);
    }),
    learn: Effect.fn("NoteProposals.learnSafely")((input) =>
      learn(input).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("telegram learning failed", { bot: input.bot.threadId, cause }).pipe(
            Effect.as({
              proposed: 0,
              refused: 0,
              calls: 1,
              error: "could not learn from Telegram",
            }),
          ),
        ),
      ),
    ),
  });
});

export const layer = Layer.effect(NoteProposals, make);
