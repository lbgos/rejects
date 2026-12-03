import { assert, describe, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as Vault from "../connections/VaultClient.ts";
import Migration093 from "../persistence/Migrations/093_TelegramDesk.ts";
import Migration094 from "../persistence/Migrations/094_TelegramLearn.ts";
import Migration095 from "../persistence/Migrations/095_TelegramReplies.ts";
import type { CardButton } from "../telegram/Telegram.ts";
import { type NewReply, Replies, layer as RepliesLayer } from "./Replies.ts";
import * as Store from "./TelegramDeskStore.ts";

const NOW = 1_800_000_000_000;
const BOT = ThreadId.make("kindergarten");
const PARENTS = -1_001_234_567_890;
const OKSANA = 3003;
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

type SendAnswer =
  | {
      readonly messageId: number | null;
      readonly retryAfter: number | null;
      readonly peerFlood: boolean;
      readonly outcome?: "answered" | "unconfirmed" | "delivered" | null;
      readonly delivered?: string | null;
    }
  | "unavailable";

/** The vault's `/tg/send`: every request, answered from a queue, else with a new message id. */
const makeVault = () => {
  const sends: Array<Record<string, unknown>> = [];
  const answers: Array<SendAnswer> = [];
  const call = <S extends Schema.Top>(path: string, body: object, _success: S) =>
    Effect.gen(function* () {
      // Lets a second decide run while this one waits on the vault.
      yield* Effect.yieldNow;
      sends.push({ path, ...body });
      const answer = answers.shift() ?? {
        messageId: 900 + sends.length,
        retryAfter: null,
        peerFlood: false,
      };
      if (answer === "unavailable")
        return yield* new Vault.VaultCallError({ message: "vault down", unavailable: true });
      return { outcome: null, ...answer } as S["Type"];
    });
  return {
    sends,
    answers,
    layer: Layer.succeed(Vault.VaultClient, Vault.VaultClient.of({ call })),
  };
};

const card = (chatId: number, fields: Partial<NewReply> = {}): NewReply => ({
  botThreadId: BOT,
  accountKey: "b",
  chatId,
  chatTitle: chatId === OKSANA ? "Оксана" : "Група Сонечко",
  chatKind: chatId === OKSANA ? "dm" : "group",
  replyTo: 40,
  excerpt: "Оксана: Підкажіть, до котрої можна забрати Марічку?",
  draft: "Добрий день! До 18:00.",
  topic: "hours",
  why: "Hours note",
  at: iso(NOW - 60_000),
  ...fields,
});

const setup = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* TestClock.setTime(NOW);
  yield* Migration093;
  yield* Migration094;
  yield* Migration095;
  for (const [chatId, kind] of [
    [PARENTS, "group"],
    [OKSANA, "dm"],
  ] as const)
    yield* sql`
      INSERT INTO tg_chats (bot_thread_id, chat_id, account_key, kind, title, mode, bound_at)
      VALUES (${BOT}, ${chatId}, 'b', ${kind}, 'chat', 'draft', ${iso(NOW - 86_400_000)})
    `;
  const vault = makeVault();
  const replies = yield* Replies.pipe(
    Effect.provide(RepliesLayer.pipe(Layer.provide(vault.layer))),
  );
  return { sql, vault, replies };
});

const database = Store.layer.pipe(
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
);
const test = <A, E>(
  name: string,
  body: () => Effect.Effect<A, E, Store.TelegramDeskStore | SqlClient.SqlClient>,
) => it.effect(name, () => body().pipe(Effect.provide(database)));

describe("Replies", () => {
  test("a card sends exactly the text the owner saw or wrote, once", () =>
    Effect.gen(function* () {
      const { sql, vault, replies } = yield* setup;
      const group = yield* replies.create(card(PARENTS));
      // A double tap, or a second device, decides the same card twice at once.
      const tap = replies.decide({ id: group.id, action: "send" }).pipe(
        Effect.map((reply) => reply.status),
        Effect.catch((error) => Effect.succeed(error.message)),
      );
      assert.deepStrictEqual(
        (yield* Effect.all([tap, tap], { concurrency: "unbounded" })).toSorted(),
        ["This reply was already decided.", "sent"],
      );
      assert.deepStrictEqual(vault.sends, [
        {
          path: "/tg/send",
          accountKey: "b",
          chatId: PARENTS,
          replyTo: 40,
          text: "Добрий день! До 18:00.",
          actor: "user",
          delayMs: 3_100,
          key: group.id,
        },
      ]);
      const [sent] = yield* replies.list(BOT);
      assert.deepStrictEqual(
        [sent?.status, sent?.sentText, sent?.edited],
        ["sent", "Добрий день! До 18:00.", false],
      );

      // Her edit goes out as written and is stored as hers, so learning reads it.
      const dm = yield* replies.create(card(OKSANA));
      const edited = yield* replies.decide({
        id: dm.id,
        action: "send",
        text: " До 17:30 сьогодні. ",
      });
      assert.deepStrictEqual(
        [edited.status, edited.sentText, edited.edited],
        ["sent", "До 17:30 сьогодні.", true],
      );
      assert.strictEqual(vault.sends.at(-1)?.text, "До 17:30 сьогодні.");
      const stored = yield* sql<{
        readonly chat: number;
        readonly sender: string;
        readonly text: string;
      }>`
        SELECT chat_id AS chat, sender, text FROM tg_messages ORDER BY chat_id
      `;
      assert.deepStrictEqual(stored, [
        { chat: PARENTS, sender: "desk", text: "Добрий день! До 18:00." },
        { chat: OKSANA, sender: "owner", text: "До 17:30 сьогодні." },
      ]);

      // Skip never reaches the vault.
      const skipped = yield* replies.create(card(OKSANA, { replyTo: 41 }));
      assert.strictEqual(
        (yield* replies.decide({ id: skipped.id, action: "skip" })).status,
        "skipped",
      );
      assert.strictEqual(vault.sends.length, 2);
    }));

  test("a stale card never sends: a newer burst, a move, Draft turned off", () =>
    Effect.gen(function* () {
      const { sql, vault, replies } = yield* setup;
      const older = yield* replies.create(card(PARENTS));
      const newer = yield* replies.create(card(PARENTS, { replyTo: 41, draft: "Так." }));
      const refused = (id: string) =>
        replies.decide({ id, action: "send" }).pipe(
          Effect.as("sent"),
          Effect.catch((error) => Effect.succeed(error.message)),
        );
      assert.match(yield* refused(older.id), /closed/);

      yield* sql`UPDATE tg_chats SET account_key = 'c' WHERE chat_id = ${PARENTS}`;
      assert.match(yield* refused(newer.id), /moved/);
      assert.match(yield* refused(newer.id), /closed/);

      const dm = yield* replies.create(card(OKSANA));
      yield* sql`UPDATE tg_chats SET mode = 'read' WHERE chat_id = ${OKSANA}`;
      assert.match(yield* refused(dm.id), /Draft mode/);
      assert.deepStrictEqual(vault.sends, []);
      assert.deepStrictEqual(
        (yield* replies.list(BOT)).map((reply) => reply.status),
        ["superseded", "superseded", "superseded"],
      );
    }));

  test("a lost answer asks again with the same key; a ceiling reopens the card", () =>
    Effect.gen(function* () {
      const { vault, replies } = yield* setup;
      const group = yield* replies.create(card(PARENTS));
      vault.answers.push("unavailable");
      assert.strictEqual(
        (yield* replies.decide({ id: group.id, action: "send" })).status,
        "sending",
      );
      yield* replies.tick;
      assert.strictEqual(vault.sends.length, 1);
      yield* TestClock.adjust("61 seconds");
      yield* replies.tick;
      assert.deepStrictEqual(
        vault.sends.map((send) => send.key),
        [group.id, group.id],
      );
      assert.strictEqual((yield* replies.list(BOT))[0]?.status, "sent");

      const dm = yield* replies.create(card(OKSANA));
      vault.answers.push({ messageId: null, retryAfter: 20, peerFlood: false });
      const held = yield* replies.decide({ id: dm.id, action: "send" });
      assert.deepStrictEqual([held.status, held.retryAt], ["pending", iso(NOW + 61_000 + 20_000)]);
      assert.strictEqual((yield* replies.decide({ id: dm.id, action: "send" })).status, "sent");
    }));

  test("the Telegram card sends what it shows, once, and her reply to it rewrites the draft", () =>
    Effect.gen(function* () {
      const { sql, vault, replies } = yield* setup;
      const cards = new Map<
        number,
        { text: string; buttons: ReadonlyArray<CardButton> | undefined }
      >();
      yield* replies.attach({
        send: (text, buttons) =>
          Effect.sync(() => {
            cards.set(500 + cards.size, { text, buttons });
            return 499 + cards.size;
          }),
        edit: (messageId, text, buttons) =>
          Effect.sync(() => void cards.set(messageId, { text, buttons })),
      });
      const reply = yield* replies.create(card(OKSANA));
      const shown = () => cards.get(500)!;
      assert.include(shown().text, "Добрий день! До 18:00.");
      const tap = (key: "s" | "e" | "i") =>
        shown().buttons!.find((b) => b.data.split(":")[2] === key)!.data;
      const firstSend = tap("s");

      assert.match((yield* replies.tap(tap("e"))) ?? "", /Reply to this card/);
      assert.isTrue(yield* replies.revise(500, "До 17:30 сьогодні."));
      assert.include(shown().text, "До 17:30 сьогодні.");
      // A tap on the card as it was before her reply sends nothing.
      assert.match((yield* replies.tap(firstSend)) ?? "", /out of date/);
      assert.deepStrictEqual(vault.sends, []);

      const send = tap("s");
      assert.isUndefined(yield* replies.tap(send));
      assert.match((yield* replies.tap(send)) ?? "", /already decided/);
      assert.deepStrictEqual(
        vault.sends.map((sent) => [sent.key, sent.text]),
        [[reply.id, "До 17:30 сьогодні."]],
      );
      assert.include(shown().text, "✅ Sent");
      assert.isUndefined(shown().buttons);
      const stored = yield* sql<{ readonly sender: string }>`SELECT sender FROM tg_messages`;
      assert.deepStrictEqual(stored, [{ sender: "owner" }]);
      // A reply to a closed card is an ordinary message to the bot.
      assert.isFalse(yield* replies.revise(500, "Дякую"));

      // A web tab still showing the draft from before her Telegram edit cannot send it.
      const group = yield* replies.create(card(PARENTS));
      assert.isTrue(yield* replies.revise(501, "Так, до 17:30."));
      const stale = yield* replies
        .decide({ id: group.id, action: "send", text: group.draft, version: group.version })
        .pipe(Effect.flip);
      assert.match(stale.message, /changed in Telegram/);
      assert.strictEqual(vault.sends.length, 1);
    }));

  test("an answered message closes the card; an unconfirmed send leaves it to her", () =>
    Effect.gen(function* () {
      const { vault, replies } = yield* setup;
      const group = yield* replies.create(card(PARENTS));
      const other = yield* replies.create(card(OKSANA));
      vault.answers.push({
        messageId: null,
        retryAfter: null,
        peerFlood: false,
        outcome: "answered",
      });
      const answered = yield* replies.decide({ id: group.id, action: "send" });
      assert.deepStrictEqual(
        [answered.status, answered.error],
        ["superseded", "You already answered this message in Telegram."],
      );
      vault.answers.push({
        messageId: null,
        retryAfter: null,
        peerFlood: false,
        outcome: "unconfirmed",
      });
      const unconfirmed = yield* replies.decide({ id: other.id, action: "send" });
      assert.strictEqual(unconfirmed.status, "pending");
      assert.match(unconfirmed.error ?? "", /did not confirm/);
      assert.strictEqual((yield* replies.decide({ id: other.id, action: "send" })).status, "sent");
      assert.deepStrictEqual(
        vault.sends.map((sent) => sent.key),
        [group.id, other.id, other.id],
      );
    }));

  test("an edit after an unconfirmed send that had landed says which words went out", () =>
    Effect.gen(function* () {
      const { sql, vault, replies } = yield* setup;
      const dm = yield* replies.create(card(OKSANA));
      vault.answers.push({
        messageId: 950,
        retryAfter: null,
        peerFlood: false,
        outcome: "delivered",
        delivered: "Добрий день! До 18:00.",
      });
      const sent = yield* replies.decide({ id: dm.id, action: "send", text: "До 17:00." });
      assert.deepStrictEqual(
        [sent.status, sent.sentText, sent.edited],
        ["sent", "Добрий день! До 18:00.", false],
      );
      assert.match(sent.error ?? "", /earlier version was already delivered/);
      const stored = yield* sql<{ readonly text: string }>`SELECT text FROM tg_messages`;
      assert.deepStrictEqual(stored, [{ text: "Добрий день! До 18:00." }]);
    }));

  test("a card's why holds no link, mention or long number, whoever wrote it", () =>
    Effect.gen(function* () {
      const { replies } = yield* setup;
      const reply = yield* replies.create(
        card(PARENTS, {
          why: "Оплата на https://pay-sadok.example/dec, пишіть @buh_sadok_bot, картка 5375 4141 0000 9999",
        }),
      );
      assert.notMatch(reply.why, /https?:|pay-sadok|@buh|5375/);
      assert.match(reply.why, /^Оплата на/);
    }));
});
