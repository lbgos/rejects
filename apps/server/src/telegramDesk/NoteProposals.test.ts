import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  BOT_MEMORY_NOTES_MAX,
  type BotMemory,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as Memory from "../bots/BotMemoryStore.ts";
import * as Config from "../config.ts";
import Migration093 from "../persistence/Migrations/093_TelegramDesk.ts";
import Migration094 from "../persistence/Migrations/094_TelegramLearn.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import type { LearnNote } from "./learn.ts";
import * as Proposals from "./NoteProposals.ts";

const BOT = ThreadId.make("kindergarten");
const GROUP = -1_001_234_567_890;
const MODEL = { instanceId: ProviderInstanceId.make("deepseek"), model: "deepseek-v4.1-flash" };

const answers: ReadonlyArray<LearnNote> = [
  {
    kind: "sop",
    text: "Оплата на картку 4149 4993 1234 5678",
    question: "Можна оплатити на картку?",
    messageId: `${GROUP}:2`,
    quote: "так",
  },
  {
    kind: "sop",
    text: "Садок працює з 7:30 до 18:00",
    question: "Коли відкривається садок?",
    messageId: `${GROUP}:4`,
    quote: "Садок працює з 7:30 до 18:00",
  },
  {
    kind: "style",
    text: "Вітається «Добрий день!» і бажає гарного дня",
    question: "",
    messageId: `${GROUP}:4`,
    quote: "Добрий день!",
  },
];

it.effect("nothing reaches memory before Accept; an accepted proposal is the user's note", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* Migration093;
    yield* TestClock.setTime(Date.parse("2026-11-12T03:30:00.000Z"));
    yield* sql`
      INSERT INTO tg_chats (bot_thread_id, chat_id, account_key, kind, title, mode, bound_at)
      VALUES (${BOT}, ${GROUP}, 'a', 'group', 'Група Сонечко', 'read', '2026-11-01T00:00:00.000Z')
    `;
    // Stored before forwards were marked: Telegram shows a forward with no marker in its text.
    yield* sql`
      INSERT INTO tg_messages (account_key, chat_id, message_id, bot_thread_id, at, sender,
        sender_id, sender_name, text, media, reply_to, mentioned)
      VALUES ('a', ${GROUP}, 0, ${BOT}, '2026-11-09T09:00:00.000Z', 'owner', 1, 'Олена',
        'Оплата за грудень на картку 5375 4141 0000 1234', NULL, NULL, 0)
    `;
    yield* Migration094;
    const message = (id: number, sender: string, text: string, at: string) => sql`
      INSERT INTO tg_messages (account_key, chat_id, message_id, bot_thread_id, at, sender,
        sender_id, sender_name, text, media, reply_to, mentioned, forwarded)
      VALUES ('a', ${GROUP}, ${id}, ${BOT}, ${at}, ${sender}, ${sender === "owner" ? 1 : 2},
        ${sender === "owner" ? "Олена" : "Оксана"}, ${text}, NULL, NULL, 0, 0)
    `;
    yield* message(1, "them", "Можна на картку 4149 4993 1234 5678?", "2026-11-10T09:00:00.000Z");
    yield* message(2, "owner", "так", "2026-11-10T09:01:00.000Z");
    yield* message(3, "them", "Коли відкривається садок?", "2026-11-10T10:00:00.000Z");
    yield* message(
      4,
      "owner",
      "Добрий день! Садок працює з 7:30 до 18:00. Гарного дня 🌸",
      "2026-11-10T10:05:00.000Z",
    );

    const prompts = yield* Ref.make<ReadonlyArray<string>>([]);
    const memory = yield* Memory.BotMemoryStore;
    const proposals = yield* Proposals.NoteProposals.pipe(
      Effect.provide(
        Proposals.layer.pipe(
          Layer.provide(
            Layer.mock(TextGeneration.TextGeneration)({
              generateStructured: (input) =>
                Ref.update(prompts, (all) => [...all, input.prompt]).pipe(
                  // oxlint-disable-next-line t3code/no-inline-schema-compile -- the mock decodes with the schema each call passes
                  Effect.andThen(Schema.decodeEffect(input.outputSchema)({ notes: answers })),
                  Effect.orDie,
                ),
            }),
          ),
        ),
      ),
    );
    const learn = proposals.learn({
      bot: { threadId: BOT, name: "Садочок" },
      model: MODEL,
      onUsage: () => undefined,
    });

    const first = yield* learn;
    assert.deepStrictEqual([first.proposed, first.refused, first.calls], [2, 1, 1]);
    const prompt = (yield* Ref.get(prompts))[0]!;
    assert.include(prompt, `[${GROUP}:2]`);
    assert.include(prompt, 'answering Оксана: "Можна на картку');
    assert.notInclude(prompt, "5375");
    const listed = yield* proposals.list(BOT);
    assert.deepStrictEqual(
      listed.map((p) => [p.kind, p.text, p.chatTitle]),
      [
        ["style", "Вітається «Добрий день!» і бажає гарного дня", "Група Сонечко"],
        ["sop", "Садок працює з 7:30 до 18:00", "Група Сонечко"],
      ],
    );
    assert.isFalse(listed.some((p) => /\d{4}/.test(p.text + p.question)));
    assert.deepStrictEqual(yield* memory.notes(BOT), []);

    // The cursor moved: a second night with nothing new makes no call.
    assert.strictEqual((yield* learn).calls, 0);

    const [style, hours] = listed;
    yield* proposals.accept(style!.id);
    yield* proposals.accept(hours!.id, "Садок працює з 7:30 до 18:00, у суботу зачинено");
    const notes = yield* memory.notes(BOT);
    assert.deepStrictEqual(
      notes.map((n) => [n.text, n.source.by, n.pinned ?? null]),
      [
        ["Вітається «Добрий день!» і бажає гарного дня", "user", "user"],
        ["Садок працює з 7:30 до 18:00, у суботу зачинено", "user", null],
      ],
    );
    assert.deepStrictEqual(yield* proposals.list(BOT), []);
    const twice = yield* proposals.accept(hours!.id).pipe(Effect.flip);
    assert.include(twice.message, "already decided");

    // A rerun over the same messages offers nothing decided before.
    yield* sql`DELETE FROM tg_learn`;
    const again = yield* learn;
    assert.deepStrictEqual([again.proposed, again.calls], [0, 1]);
  }).pipe(
    Effect.provide(
      Layer.effect(Memory.BotMemoryStore, Memory.makeMemoryStore).pipe(
        Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
        Layer.provideMerge(Config.layerTest(process.cwd(), { prefix: "note-proposals" })),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);

it.effect("Accept waits while memory is full; a rejected proposal is never offered again", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* Migration093;
    yield* Migration094;
    yield* sql`
      INSERT INTO tg_chats (bot_thread_id, chat_id, account_key, kind, title, mode, bound_at)
      VALUES (${BOT}, ${GROUP}, 'a', 'group', 'Група', 'read', '2026-11-01T00:00:00.000Z')
    `;
    yield* sql`
      INSERT INTO tg_messages (account_key, chat_id, message_id, bot_thread_id, at, sender,
        sender_id, sender_name, text, media, reply_to, mentioned, forwarded)
      VALUES ('a', ${GROUP}, 4, ${BOT}, '2026-11-10T10:05:00.000Z', 'owner', 1, 'Олена',
        'Добрий день! Садок працює з 7:30 до 18:00. Гарного дня 🌸', NULL, NULL, 0, 0)
    `;
    const proposals = yield* Proposals.NoteProposals.pipe(
      Effect.provide(
        Proposals.layer.pipe(
          Layer.provide(
            Layer.mock(TextGeneration.TextGeneration)({
              generateStructured: (input) =>
                // oxlint-disable-next-line t3code/no-inline-schema-compile -- the mock decodes with the schema each call passes
                Schema.decodeEffect(input.outputSchema)({ notes: [answers[1]!] }).pipe(
                  Effect.orDie,
                ),
            }),
          ),
        ),
      ),
    );
    const learn = proposals.learn({
      bot: { threadId: BOT, name: "Садочок" },
      model: MODEL,
      onUsage: () => undefined,
    });
    yield* learn;
    const [hours] = yield* proposals.list(BOT);
    const memory = yield* Memory.BotMemoryStore;
    yield* memory.edit(BOT, () =>
      Array.from({ length: BOT_MEMORY_NOTES_MAX }, (_, n): BotMemory[number] => ({
        id: `n${n}`,
        text: `Note ${n}`,
        status: "fresh",
        source: { by: "user", at: "2026-11-01T00:00:00.000Z" },
      })),
    );
    const full = yield* proposals.accept(hours!.id).pipe(Effect.flip);
    assert.include(full.message, "Memory is full");
    assert.strictEqual((yield* proposals.list(BOT)).length, 1);
    yield* proposals.reject(hours!.id);
    yield* sql`DELETE FROM tg_learn`;
    assert.strictEqual((yield* learn).proposed, 0);
    assert.deepStrictEqual(yield* proposals.list(BOT), []);
  }).pipe(
    Effect.provide(
      Layer.effect(Memory.BotMemoryStore, Memory.makeMemoryStore).pipe(
        Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
        Layer.provideMerge(Config.layerTest(process.cwd(), { prefix: "note-proposals" })),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);

it.effect("a night reads at most 13 batches of 40 answers, each with its question", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* Migration093;
    yield* Migration094;
    yield* sql`
      INSERT INTO tg_chats (bot_thread_id, chat_id, account_key, kind, title, mode, bound_at)
      VALUES (${BOT}, ${GROUP}, 'a', 'group', 'Група', 'read', '2026-11-01T00:00:00.000Z')
    `;
    const insert = (
      from: number,
      count: number,
      sender: string,
      start: string,
      step: string,
      forwarded: number | null = 0,
    ) => sql`
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count})
      INSERT INTO tg_messages (account_key, chat_id, message_id, bot_thread_id, at, sender,
        sender_id, sender_name, text, media, reply_to, mentioned, forwarded)
      SELECT 'a', ${GROUP}, ${from} + i, ${BOT},
        strftime('%Y-%m-%dT%H:%M:%fZ', ${start}, '+' || (i * ${step}) || ' seconds'),
        ${sender}, ${sender === "owner" ? 1 : 2}, ${sender === "owner" ? "Олена" : "Оксана"},
        ${sender === "owner" ? "Відповідь " : "Питання "} || i, NULL, NULL, 0, ${forwarded}
      FROM n
    `;
    // 520 answers stored before forwards were marked, which must not use up the night.
    yield* insert(40_000, 520, "owner", "2026-10-30T00:00:00", "60", null);
    // 2,100 parent messages just before the first answer, then a question 10 s before each answer.
    yield* insert(20_000, 2_100, "them", "2026-10-31T23:40:00", "0.5");
    yield* insert(10_000, 530, "them", "2026-10-31T23:59:50", "60");
    yield* insert(0, 530, "owner", "2026-11-01T00:00:00", "60");
    // Answers 520 and 521 share a second, across the night's limit.
    yield* sql`
      UPDATE tg_messages SET at = (SELECT at FROM tg_messages WHERE message_id = 520)
      WHERE message_id = 521
    `;
    const batches = yield* Ref.make<
      ReadonlyArray<{ readonly ids: ReadonlyArray<number>; readonly answered: number }>
    >([]);
    const proposals = yield* Proposals.NoteProposals.pipe(
      Effect.provide(
        Proposals.layer.pipe(
          Layer.provide(
            Layer.mock(TextGeneration.TextGeneration)({
              generateStructured: (input) =>
                Ref.update(batches, (all) => [
                  ...all,
                  {
                    ids: [...input.prompt.matchAll(/^\[-?\d+:(\d+)\]/gmu)].map((m) => Number(m[1])),
                    answered: input.prompt.match(/\(answering Оксана: "Питання/gu)?.length ?? 0,
                  },
                ]).pipe(
                  // oxlint-disable-next-line t3code/no-inline-schema-compile -- the mock decodes with the schema each call passes
                  Effect.andThen(Schema.decodeEffect(input.outputSchema)({ notes: [] })),
                  Effect.orDie,
                ),
            }),
          ),
        ),
      ),
    );
    const learn = proposals.learn({
      bot: { threadId: BOT, name: "Садочок" },
      model: MODEL,
      onUsage: () => undefined,
    });
    assert.strictEqual((yield* learn).calls, 13);
    assert.deepStrictEqual(
      (yield* Ref.getAndSet(batches, [])).map((b) => [b.ids.length, b.ids[0], b.answered]),
      Array.from({ length: 13 }, (_, n) => [40, n * 40 + 1, 40]),
    );
    assert.strictEqual((yield* learn).calls, 1);
    assert.deepStrictEqual(
      (yield* Ref.get(batches)).map((b) => [b.ids, b.answered]),
      [[Array.from({ length: 10 }, (_, n) => 521 + n), 10]],
    );
  }).pipe(
    Effect.provide(
      Layer.effect(Memory.BotMemoryStore, Memory.makeMemoryStore).pipe(
        Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
        Layer.provideMerge(Config.layerTest(process.cwd(), { prefix: "note-proposals" })),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);
