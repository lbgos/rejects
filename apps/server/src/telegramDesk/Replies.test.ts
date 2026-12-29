import { assert, describe, it } from "@effect/vitest";
import { CARD_WITHDRAWN, RunId, ThreadId, type TgReply } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { makeTestRuns } from "../bots/RunCards.testkit.ts";
import * as RunCards from "../bots/RunCards.ts";
import * as Vault from "../connections/VaultClient.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import Migration093 from "../persistence/Migrations/093_TelegramDesk.ts";
import Migration094 from "../persistence/Migrations/094_TelegramLearn.ts";
import Migration095 from "../persistence/Migrations/095_TelegramReplies.ts";
import Migration096 from "../persistence/Migrations/096_TelegramAutopilot.ts";
import Migration098 from "../persistence/Migrations/098_TelegramReplyOpenedBy.ts";
import Migration099 from "../persistence/Migrations/099_TelegramReplyDoubt.ts";
import type { CardButton } from "../telegram/Telegram.ts";
import { autopilotDigest, type NewReply, Replies, layer as RepliesLayer } from "./Replies.ts";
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
      readonly brief?: boolean;
      readonly gap?: boolean;
    }
  | "unavailable"
  | { readonly refused: string };

const HOLDING = "Дякуємо! Відповімо трохи згодом.";

/** The vault's `/tg/send`: every request, answered from a queue, else with a new message id. */
const makeVault = () => {
  const sends: Array<Record<string, unknown>> = [];
  const answers: Array<SendAnswer> = [];
  const autopilot = { until: iso(NOW + 86_400_000), paused: false, holding: HOLDING };
  const call = <S extends Schema.Top>(path: string, body: object, _success: S) =>
    Effect.gen(function* () {
      // Lets a second decide run while this one waits on the vault.
      yield* Effect.yieldNow;
      if (path === "/tg/state")
        return {
          apiSetAt: null,
          chats: [],
          accounts: [{ key: "b", autopilot: { ...autopilot, fallbackMinutes: 180 } }],
        } as S["Type"];
      sends.push({ path, ...body });
      const answer = answers.shift() ?? {
        messageId: 900 + sends.length,
        retryAfter: null,
        peerFlood: false,
      };
      if (answer === "unavailable")
        return yield* new Vault.VaultCallError({ message: "vault down", unavailable: true });
      if ("refused" in answer)
        return yield* new Vault.VaultCallError({ message: answer.refused, unavailable: false });
      return { outcome: null, ...answer } as S["Type"];
    });
  return {
    sends,
    answers,
    autopilot,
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
  yield* Migration096;
  yield* Migration098;
  yield* Migration099;
  for (const [chatId, kind] of [
    [PARENTS, "group"],
    [OKSANA, "dm"],
  ] as const)
    yield* sql`
      INSERT INTO tg_chats (bot_thread_id, chat_id, account_key, kind, title, mode, bound_at)
      VALUES (${BOT}, ${chatId}, 'b', ${kind}, 'chat', 'draft', ${iso(NOW - 86_400_000)})
    `;
  const vault = makeVault();
  const runs = makeTestRuns();
  const replies = yield* Replies.pipe(
    Effect.provide(RepliesLayer.pipe(Layer.provide(Layer.merge(vault.layer, runs.layer)))),
  );
  return { sql, vault, replies, runs: runs.world };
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

  test("a stop withdraws the reply its run drafted, but not one a limit holds after her Send", () =>
    Effect.gen(function* () {
      const { vault, replies, runs } = yield* setup;
      const edits: Array<string> = [];
      const openedBy = { threadId: BOT, runId: RunId.make("r1") };
      runs.start(BOT, "r1");
      // Skip asks nothing of the run.
      const skipped = yield* replies.create(card(PARENTS, { openedBy }));
      runs.broken = true;
      assert.strictEqual(
        (yield* replies.decide({ id: skipped.id, action: "skip" })).status,
        "skipped",
      );
      runs.broken = false;
      yield* replies.attach({
        send: () => Effect.succeed(500),
        edit: (_id, text, buttons) =>
          Effect.sync(
            () => void edits.push(`${text}\n${buttons === undefined ? "closed" : "open"}`),
          ),
      });
      const drafted = yield* replies.create(card(PARENTS, { openedBy }));
      const held = yield* replies.create(card(OKSANA, { openedBy }));
      vault.answers.push({ messageId: null, retryAfter: 20, peerFlood: false });
      yield* replies.decide({ id: held.id, action: "send" });
      runs.stop("r1");

      const refused = yield* Effect.flip(replies.decide({ id: drafted.id, action: "send" }));
      assert.strictEqual(refused.message, CARD_WITHDRAWN);
      assert.match(edits.at(-1) ?? "", /Withdrawn: you stopped the run[^]*closed$/);
      const byId = new Map((yield* replies.list(BOT)).map((reply) => [reply.id, reply]));
      assert.deepInclude(byId.get(drafted.id), { status: "superseded", error: CARD_WITHDRAWN });
      assert.strictEqual(byId.get(held.id)?.status, "pending");
      assert.strictEqual(vault.sends.length, 1);
      assert.strictEqual((yield* replies.decide({ id: held.id, action: "send" })).status, "sent");
    }));

  it.effect.each(["send", "skip", "Telegram's Send"] as const)(
    "a stop that wins between the look and the taking of a press names itself: %s",
    (press) =>
      Effect.gen(function* () {
        const { sql, vault, replies, runs } = yield* setup.pipe(
          Effect.provide(
            Layer.mock(Threads.ThreadManagementService)({
              getThreadRecords: () =>
                Effect.succeed({
                  messages: [
                    {
                      role: "user",
                      createdBy: "user",
                      text: "Привіт, що нового?",
                      createdAt: DateTime.makeUnsafe(NOW),
                    },
                  ],
                } as never),
            }),
          ),
        );
        runs.start(BOT, "r1");
        const { id } = yield* replies.create(
          card(PARENTS, { openedBy: { threadId: BOT, runId: RunId.make("r1") } }),
        );
        const [stored] = yield* sql<{ readonly nonce: string }>`
          SELECT nonce FROM bot_replies WHERE id = ${id}
        `;
        // A press reads the clock once, after its look at the card and before it takes it.
        let stop: Effect.Effect<unknown> = Effect.suspend(() => {
          stop = Effect.void;
          runs.stop("r1");
          return runs.cards.settle;
        });
        const clock = yield* Clock.Clock;
        const said = yield* (
          press === "Telegram's Send"
            ? replies.tap(`rp:${id}:s:${stored!.nonce}`)
            : Effect.map(Effect.flip(replies.decide({ id, action: press })), (e) => e.message)
        ).pipe(
          Effect.provideService(Clock.Clock, {
            ...clock,
            currentTimeMillis: Effect.suspend(() => Effect.andThen(stop, clock.currentTimeMillis)),
          }),
        );
        assert.strictEqual(
          said,
          press === "Telegram's Send" ? RunCards.WITHDRAWN.uk : CARD_WITHDRAWN,
        );
        assert.deepStrictEqual(vault.sends, []);
      }).pipe(Effect.provide(database)),
  );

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
      assert.isTrue(unconfirmed.endUnknown);
      assert.isFalse(answered.endUnknown);
      assert.deepInclude(yield* replies.decide({ id: other.id, action: "send" }), {
        status: "sent",
        endUnknown: false,
      });
      assert.deepStrictEqual(
        vault.sends.map((sent) => sent.key),
        [group.id, other.id, other.id],
      );
    }));

  test("a send the vault never answered ends unknown after 48 hours, an unsent card does not", () =>
    Effect.gen(function* () {
      const { vault, replies } = yield* setup;
      const at = iso(NOW - 47 * 3_600_000);
      const group = yield* replies.create(card(PARENTS, { at }));
      const other = yield* replies.create(card(OKSANA, { at }));
      assert.notProperty(other, "endUnknown");
      vault.answers.push("unavailable");
      yield* replies.decide({ id: group.id, action: "send" });
      yield* TestClock.adjust("2 hours");
      yield* replies.tick;
      const ends = new Map(
        (yield* replies.list(BOT)).map((reply) => [reply.id, [reply.status, reply.endUnknown]]),
      );
      assert.deepStrictEqual(ends.get(group.id), ["failed", true]);
      assert.deepStrictEqual(ends.get(other.id), ["lapsed", false]);
    }));

  const nothing = { messageId: null, retryAfter: null, peerFlood: false };
  const unconfirmed: SendAnswer = { ...nothing, outcome: "unconfirmed" };
  it.effect.each<{
    readonly when: string;
    readonly answers: ReadonlyArray<SendAnswer>;
    readonly press: ReadonlyArray<"send" | "skip" | "tick">;
    readonly ends: readonly [string, boolean];
  }>([
    {
      when: "a limit holds the second send",
      answers: [unconfirmed, { ...nothing, retryAfter: 3600 }],
      press: ["send", "send"],
      ends: ["pending", true],
    },
    {
      when: "she skips it after a limit",
      answers: [unconfirmed, { ...nothing, retryAfter: 3600 }],
      press: ["send", "send", "skip"],
      ends: ["skipped", true],
    },
    {
      when: "the second send is refused",
      answers: [unconfirmed, { refused: "This chat moved." }],
      press: ["send", "send"],
      ends: ["failed", true],
    },
    {
      when: "the vault's answer was lost and the retry is refused",
      answers: ["unavailable", { refused: "This chat moved." }],
      press: ["send", "tick"],
      ends: ["failed", true],
    },
    {
      when: "the second send goes out",
      answers: [unconfirmed],
      press: ["send", "send"],
      ends: ["sent", false],
    },
    {
      when: "the only send is refused",
      answers: [{ refused: "This chat moved." }],
      press: ["send"],
      ends: ["failed", false],
    },
  ])("a send that may have landed stays in doubt until one is sent: $when", (row) =>
    Effect.gen(function* () {
      const { vault, replies } = yield* setup;
      const { id } = yield* replies.create(card(OKSANA));
      vault.answers.push(...row.answers);
      for (const action of row.press)
        if (action === "tick") {
          yield* TestClock.adjust("10 minutes");
          yield* replies.tick;
        } else yield* replies.decide({ id, action });
      const reply = (yield* replies.list(BOT))[0];
      assert.deepStrictEqual<unknown>([reply?.status, reply?.endUnknown], row.ends);
    }).pipe(Effect.provide(database)),
  );

  it.effect.each([
    { when: "the retry is refused", hours: 1 },
    { when: "the message is too old to answer", hours: 49 },
  ])("a send the server was stopped in ends unknown when $when", ({ hours }) =>
    Effect.gen(function* () {
      const { sql, vault, replies } = yield* setup;
      const { id } = yield* replies.create(card(OKSANA));
      yield* sql`
        UPDATE bot_replies SET status = 'sending', decided_at = ${iso(NOW)} WHERE id = ${id}
      `;
      vault.answers.push({ refused: "This chat moved." });
      yield* TestClock.adjust(`${hours} hours`);
      yield* replies.tick;
      const rows = yield* sql<{
        readonly status: string;
        readonly doubt: number;
      }>`SELECT status, may_have_sent AS doubt FROM bot_replies`;
      assert.deepStrictEqual(rows, [{ status: "failed", doubt: 1 }]);
    }).pipe(Effect.provide(database)),
  );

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

  test("autopilot sends once as auto; what the vault refuses it is a card for her", () =>
    Effect.gen(function* () {
      const { vault, replies } = yield* setup;
      const sent = yield* replies.auto(card(OKSANA));
      assert.deepStrictEqual([sent.status, sent.auto, sent.held], ["sent", true, null]);
      assert.deepStrictEqual(
        vault.sends.map((send) => [send.actor, send.key === sent.id, send.text]),
        [["auto", true, "Добрий день! До 18:00."]],
      );
      vault.answers.push({ refused: "The owner wrote in this chat less than 2 hours ago." });
      const held = yield* replies.auto(card(PARENTS, { replyTo: 41 }));
      assert.deepStrictEqual(
        [held.status, held.auto, held.held, held.error],
        ["pending", false, "limit", "The owner wrote in this chat less than 2 hours ago."],
      );
      // Her tap on the held card sends as her.
      yield* replies.decide({ id: held.id, action: "send" });
      assert.deepStrictEqual(
        vault.sends.map((send) => send.actor),
        ["auto", "auto", "user"],
      );
      assert.deepStrictEqual(yield* replies.autopilotDay("b", iso(NOW - 60_000)), {
        sent: 1,
        held: 1,
        offline: 0,
        heldCards: [{ chatTitle: "Група Сонечко", held: "limit" }],
      });
    }));

  it("the digest says what autopilot sent and left to her, and why, in her language", () => {
    assert.strictEqual(
      autopilotDigest(
        {
          sent: 4,
          held: 2,
          offline: 1,
          heldCards: [
            { chatTitle: "Оксана", held: "offline" },
            { chatTitle: "Група Сонечко", held: "topic" },
          ],
        },
        "uk",
      ),
      [
        "Автопілот за добу: надіслано 4, залишено вам 2.",
        "Із них через недоступну перевірку безпеки: 1.",
        "• Оксана: Перевірка безпеки була недоступна.",
        "• Група Сонечко: Автопілот не відповідає на цю тему.",
      ].join("\n"),
    );
  });

  test("her holding reply goes out once a card waits past its time, retried until the vault takes it, never after her answer", () =>
    Effect.gen(function* () {
      const { vault, replies } = yield* setup;
      const fallbackAt = iso(NOW + 3 * 3_600_000);
      const waiting = yield* replies.create(card(OKSANA, { held: "offline", fallbackAt }));
      // She answered before its time: that parent gets no holding reply.
      const answered = yield* replies.create(card(PARENTS, { held: "veto", fallbackAt }));
      yield* replies.decide({ id: answered.id, action: "send" });
      yield* replies.tick;
      yield* TestClock.adjust("3 hours");
      // Paused: nothing yet. Then a vault that is down, then still connecting, is tried again.
      vault.autopilot.paused = true;
      yield* replies.tick;
      vault.autopilot.paused = false;
      vault.answers.push("unavailable", {
        messageId: null,
        retryAfter: 5,
        peerFlood: false,
        brief: true,
      });
      yield* replies.tick;
      yield* replies.tick;
      yield* TestClock.adjust("5 seconds");
      yield* replies.tick;
      yield* replies.tick;
      yield* replies.tick;
      const holds = (key: string) =>
        vault.sends.filter((send) => send.actor === "hold" && send.key === `hold:${key}`);
      assert.deepStrictEqual(
        holds(waiting.id).map((send) => [send.text, send.replyTo]),
        [
          [HOLDING, 40],
          [HOLDING, 40],
          [HOLDING, 40],
        ],
      );
      assert.deepStrictEqual(holds(answered.id), []);
      const shown = (yield* replies.list(BOT)).find((reply) => reply.id === waiting.id);
      assert.deepStrictEqual(
        [shown?.status, shown?.holdingAt],
        ["pending", iso(NOW + 3 * 3_600_000 + 5_000)],
      );
      // A refusal that will not change is not asked again.
      const refused = yield* replies.create(
        card(PARENTS, { replyTo: 43, held: "veto", fallbackAt: iso(NOW) }),
      );
      vault.answers.push({ refused: "The holding reply already went out in this chat today." });
      yield* replies.tick;
      yield* TestClock.adjust("2 minutes");
      yield* replies.tick;
      assert.strictEqual(holds(refused.id).length, 1);
    }));

  test("a brief wait holds a send until it may go; for autopilot a wait past its 2 h makes a card", () =>
    Effect.gen(function* () {
      const { vault, replies } = yield* setup;
      vault.answers.push({ messageId: null, retryAfter: 5, peerFlood: false, brief: true });
      const spaced = yield* replies.auto(card(OKSANA));
      assert.strictEqual(spaced.status, "sending");
      yield* replies.tick;
      yield* TestClock.adjust("5 seconds");
      yield* replies.tick;
      assert.strictEqual(
        (yield* replies.list(BOT)).find((reply) => reply.id === spaced.id)?.status,
        "sent",
      );
      assert.strictEqual(vault.sends.filter((send) => send.key === spaced.id).length, 2);
      vault.answers.push({ messageId: null, retryAfter: 36_000, peerFlood: false });
      const capped = yield* replies.auto(card(PARENTS, { replyTo: 41 }));
      vault.answers.push({ messageId: null, retryAfter: 7_200, peerFlood: false, brief: true });
      const late = yield* replies.auto(card(OKSANA, { replyTo: 42 }));
      assert.deepStrictEqual(
        [capped.status, capped.held, late.status, late.held],
        ["pending", "limit", "pending", "limit"],
      );
      // Her own send waits out a brief wait too, such as the vault reconnecting after a restart.
      const hers = yield* replies.create(card(PARENTS, { replyTo: 45 }));
      vault.answers.push({ messageId: null, retryAfter: 15, peerFlood: false, brief: true });
      assert.strictEqual(
        (yield* replies.decide({ id: hers.id, action: "send" })).status,
        "sending",
      );
      yield* TestClock.adjust("15 seconds");
      yield* replies.tick;
      assert.strictEqual(
        (yield* replies.list(BOT)).find((reply) => reply.id === hers.id)?.status,
        "sent",
      );
    }));

  test("every vault answer: the holding reply and an autopilot send wait it out in their window, or stop", () =>
    Effect.gen(function* () {
      const { sql, vault, replies } = yield* setup;
      const wait = (seconds: number) => ({
        messageId: null,
        retryAfter: seconds,
        peerFlood: false,
      });
      // The parent wrote a minute ago: autopilot may answer for 2 h, the holding reply for 48 h.
      const table: ReadonlyArray<
        readonly [
          string,
          SendAnswer,
          "again" | "stop" | number,
          "again" | TgReply["status"] | number,
        ]
      > = [
        ["the 5 s spacing or a vault still connecting", { ...wait(5), brief: true }, 5, 5],
        ["an older vault's spacing", { ...wait(5), gap: true }, 5, 5],
        ["slow mode or a flood wait", wait(60), 60, 60],
        ["a day cap that resets within 2 h", wait(3_600), 3_600, 3_600],
        ["a day cap that resets later that day", wait(36_000), 36_000, "pending"],
        ["a day cap that resets past the window", wait(48 * 3_600), "stop", "pending"],
        ["Telegram's day limit", { ...wait(86_400), peerFlood: true }, "stop", "pending"],
        ["her answer", { ...wait(0), retryAfter: null, outcome: "answered" }, "stop", "superseded"],
        [
          "a send that may have landed",
          { ...wait(0), retryAfter: null, outcome: "unconfirmed" },
          60,
          "pending",
        ],
        ["the vault down", "unavailable", "again", "again"],
        ["Auto off in that chat", { refused: "This chat is not on autopilot." }, "stop", "pending"],
      ];
      const holding: Array<readonly [string, "again" | "stop" | number]> = [];
      for (const [name, answer] of table) {
        const reply = yield* replies.create(card(OKSANA, { held: "veto", fallbackAt: iso(NOW) }));
        vault.answers.push(answer);
        yield* replies.tick;
        const [row] = yield* sql<{ readonly fallback_at: string | null }>`
          SELECT fallback_at FROM bot_replies WHERE id = ${reply.id}
        `;
        const at = row?.fallback_at ?? null;
        holding.push([
          name,
          at === null ? "stop" : at === iso(NOW) ? "again" : (Date.parse(at) - NOW) / 1000,
        ]);
      }
      assert.deepStrictEqual(
        holding,
        table.map(([name, , hold]) => [name, hold]),
      );
      const auto: Array<readonly [string, "again" | TgReply["status"] | number]> = [];
      for (const [name, answer] of table) {
        vault.answers.push(answer);
        const sent = yield* replies.auto(card(PARENTS));
        auto.push([
          name,
          sent.status !== "sending"
            ? sent.status
            : sent.retryAt === null
              ? "again"
              : (Date.parse(sent.retryAt) - NOW) / 1000,
        ]);
        if (sent.status === "pending") assert.strictEqual(sent.held, "limit");
      }
      assert.deepStrictEqual(
        auto,
        table.map(([name, , , autopilot]) => [name, autopilot]),
      );
      // Autopilot ended: the holding reply is not asked for, and never will be.
      vault.autopilot.until = iso(NOW - 1);
      const ended = yield* replies.create(card(OKSANA, { held: "veto", fallbackAt: iso(NOW) }));
      const asked = vault.sends.length;
      yield* replies.tick;
      const [row] = yield* sql<{ readonly fallback_at: string | null }>`
        SELECT fallback_at FROM bot_replies WHERE id = ${ended.id}
      `;
      assert.deepStrictEqual([vault.sends.length - asked, row?.fallback_at], [0, null]);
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
