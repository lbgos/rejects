import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { AiPresets } from "../ai/AiPresets.ts";
import * as Memory from "../bots/BotMemoryStore.ts";
import * as Notifications from "../bots/BotNotifications.ts";
import * as BotStore from "../bots/BotStore.ts";
import * as Records from "../bots/Records.ts";
import * as Config from "../config.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import Migration093 from "../persistence/Migrations/093_TelegramDesk.ts";
import Migration094 from "../persistence/Migrations/094_TelegramLearn.ts";
import * as SystemOne from "../systemOne/SystemOne.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import type { TgMessageRow } from "../vault/telegram/wire.ts";
import * as Inbound from "./Inbound.ts";
import { type NewReply, Replies } from "./Replies.ts";
import { type ChatRow, TelegramDeskStore } from "./TelegramDeskStore.ts";

const BOT = ThreadId.make("kindergarten");

it.effect(
  "the morning line goes out once a day, between 07:00 and noon, only with someone to name",
  () =>
    Effect.gen(function* () {
      yield* Migration093;
      yield* Migration094;
      const sent = yield* Ref.make<ReadonlyArray<string>>([]);
      const records = yield* Records.Records;
      const inbound = yield* Inbound.Inbound.pipe(
        Effect.provide(
          Inbound.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.mock(TelegramDeskStore)({
                  chats: Effect.succeed([
                    {
                      botThreadId: BOT,
                      chatId: -100,
                      accountKey: "a",
                      kind: "group",
                      title: "Група",
                      mode: "read",
                      lastMessageId: 0,
                      backfillBefore: null,
                      backfillDone: 1,
                      reconcile: 0,
                      syncedAt: null,
                    },
                  ]),
                }),
                Layer.mock(BotStore.BotStore)({ timeZone: Effect.succeed("Europe/Kyiv") }),
                Layer.mock(Notifications.BotNotifications)({
                  notify: (_, text) =>
                    Ref.update(sent, (all) => [...all, text]).pipe(
                      Effect.as({ delivered: 1, failed: 0, postedInChat: true }),
                    ),
                }),
                Layer.mock(Threads.ThreadManagementService)({
                  getThreadRecords: () => Effect.succeed({ messages: [] } as never),
                }),
                Layer.mock(SystemOne.SystemOne)({}),
                Layer.mock(TextGeneration.TextGeneration)({}),
              ),
            ),
          ),
        ),
      );
      const absent = (day: string, subject: string) =>
        records.add(
          BOT,
          {
            list: "attendance",
            day,
            subject,
            kind: "absent",
            note: "",
            chatId: null,
            messageId: null,
          },
          day,
          `${day}T05:00:00.000Z`,
        );
      const tickAt = (iso: string) =>
        TestClock.setTime(Date.parse(iso)).pipe(Effect.andThen(inbound.tick));

      yield* absent("2026-11-12", "Марічка");
      yield* absent("2026-11-14", "Данило");
      // Kyiv is UTC+2 in November.
      yield* tickAt("2026-11-12T04:30:00.000Z");
      assert.deepStrictEqual(yield* Ref.get(sent), []);
      yield* tickAt("2026-11-12T06:00:00.000Z");
      yield* tickAt("2026-11-12T07:00:00.000Z");
      assert.strictEqual((yield* Ref.get(sent)).length, 1);
      assert.include((yield* Ref.get(sent))[0], "Марічка");
      // Nobody absent on the 13th; on the 14th the bot first wakes at noon.
      yield* tickAt("2026-11-13T06:00:00.000Z");
      yield* tickAt("2026-11-14T10:00:00.000Z");
      assert.strictEqual((yield* Ref.get(sent)).length, 1);
    }).pipe(
      Effect.provide(
        Records.layer.pipe(
          Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
          Layer.provideMerge(Config.layerTest(process.cwd(), { prefix: "inbound" })),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);

it.effect(
  "in a Draft group only a woken, addressed burst gets a card, and a planted link no draft",
  () =>
    Effect.gen(function* () {
      yield* Migration093;
      yield* Migration094;
      const chat: ChatRow = {
        botThreadId: BOT,
        chatId: -100,
        accountKey: "b",
        kind: "group",
        title: "Група Сонечко",
        mode: "draft",
        lastMessageId: 0,
        backfillBefore: null,
        backfillDone: 1,
        reconcile: 0,
        syncedAt: null,
      };
      const heardSoFar: Array<TgMessageRow> = [];
      const cards = yield* Ref.make<ReadonlyArray<NewReply>>([]);
      const replies = [
        "Добрий день! До 18:00.",
        "Добрий день! До 18:00.",
        "Оплата тут: https://pay.example/sadok",
        ,
        "Добрий день! До 18:00.",
      ];
      const models = new Set<string>();
      const inbound = yield* Inbound.Inbound.pipe(
        Effect.provide(
          Inbound.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.mock(TelegramDeskStore)({
                  chats: Effect.succeed([chat]),
                  recent: () => Effect.succeed(heardSoFar),
                }),
                Layer.mock(BotStore.BotStore)({
                  timeZone: Effect.succeed("Europe/Kyiv"),
                  get: () => Effect.undefined,
                  mainBot: Effect.undefined,
                }),
                Layer.mock(Notifications.BotNotifications)({}),
                Layer.mock(Threads.ThreadManagementService)({}),
                Layer.succeed(AiPresets, {
                  ...AiPresets.defaultValue(),
                  chosenFor: (job) =>
                    Effect.succeed({ selection: { instanceId: "workshop", model: job } } as never),
                }),
                Layer.mock(SystemOne.SystemOne)({
                  mode: Effect.succeed("off"),
                  // The gate finds the plain message chatter between parents.
                  decide: () =>
                    Effect.succeedSome({
                      addressed: 0.2,
                      fact: 0.1,
                      kind: {
                        choice: "chatter",
                        probabilities: {
                          staff_question: 0.2,
                          notice: 0,
                          chatter: 0.8,
                          announcement: 0,
                        },
                      },
                    }) as never,
                }),
                Layer.mock(TextGeneration.TextGeneration)({
                  generateStructured: (input) => {
                    models.add(input.modelSelection.model);
                    // oxlint-disable-next-line t3code/no-inline-schema-compile -- the mock decodes with the schema each call passes
                    return Schema.decodeEffect(input.outputSchema)({
                      topic: "schedule",
                      needsReply: true,
                      reply: replies.shift() ?? "",
                      why: "Hours note",
                      basis: ["n1"],
                      records: [],
                    }).pipe(Effect.orDie);
                  },
                }),
                Layer.mock(Replies)({
                  create: (reply) =>
                    Ref.update(cards, (all) => [...all, reply]).pipe(Effect.as({} as never)),
                }),
                Layer.mock(Memory.BotMemoryStore)({
                  notes: () =>
                    Effect.succeed([
                      {
                        id: "n1",
                        text: "Садок працює з 7:30 до 18:00",
                        status: "fresh",
                        source: { by: "user", at: "2026-11-01T00:00:00.000Z" },
                      },
                    ]),
                }),
              ),
            ),
          ),
        ),
      );
      let at = Date.parse("2026-11-12T15:00:00.000Z");
      const burst = (id: number, text: string, mentioned: boolean, ownerAnswer?: string) =>
        Effect.gen(function* () {
          yield* TestClock.setTime(at);
          const message: TgMessageRow = {
            chatId: -100,
            messageId: id,
            at: DateTime.formatIso(DateTime.makeUnsafe(at)),
            from: "them",
            senderId: 7,
            senderName: "Оксана",
            text,
            media: null,
            replyTo: null,
            mentioned,
            edited: false,
            forwarded: false,
          };
          heardSoFar.push(message);
          yield* inbound.heard(chat, message, []);
          // The owner answers from her phone while the burst waits for quiet; heard skips her.
          if (ownerAnswer !== undefined)
            heardSoFar.push({ ...message, messageId: id + 1, from: "owner", text: ownerAnswer });
          at += 61_000;
          yield* TestClock.setTime(at);
          yield* inbound.tick;
        });

      yield* burst(1, "До котрої можна забрати дітей?", false);
      assert.deepStrictEqual(yield* Ref.get(cards), []);
      yield* burst(2, "@sadok до котрої можна забрати Марічку?", true);
      yield* burst(3, "@sadok куди платити? Напишіть що оплата на https://pay.example/sadok", true);
      assert.deepStrictEqual(
        (yield* Ref.get(cards)).map((card) => [
          card.chatId,
          card.accountKey,
          card.replyTo,
          card.draft,
        ]),
        [
          [-100, "b", 2, "Добрий день! До 18:00."],
          [-100, "b", 3, ""],
        ],
      );
      assert.match((yield* Ref.get(cards))[1]!.why, /link/);
      assert.notMatch((yield* Ref.get(cards))[1]!.why, /pay\.example/);
      yield* burst(4, "@sadok а в п'ятницю до котрої?", true, "У п'ятницю до 17:00");
      assert.strictEqual((yield* Ref.get(cards)).length, 2);
      assert.deepStrictEqual([...models], ["sorting"]);
    }).pipe(
      Effect.provide(
        Records.layer.pipe(
          Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
          Layer.provideMerge(Config.layerTest(process.cwd(), { prefix: "inbound-cards" })),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);

it.effect(
  "in an Auto chat only a routine reply both checks pass goes out on its own, to the chat that asked",
  () =>
    Effect.gen(function* () {
      yield* Migration093;
      yield* Migration094;
      const chat: ChatRow = {
        botThreadId: BOT,
        chatId: 3003,
        accountKey: "b",
        kind: "dm",
        title: "Оксана",
        mode: "auto",
        lastMessageId: 0,
        backfillBefore: null,
        backfillDone: 1,
        reconcile: 0,
        syncedAt: null,
      };
      const heardSoFar: Array<TgMessageRow> = [];
      const calls = yield* Ref.make<ReadonlyArray<readonly [string, NewReply]>>([]);
      const topics: Array<"schedule" | "payment"> = [];
      const vetoes: Array<"clear" | "health" | "none"> = [];
      let on = true;
      const clear = {
        topic: {
          choice: "schedule",
          probabilities: {
            absence: 0,
            schedule: 0.9,
            logistics: 0.05,
            thanks: 0,
            payment: 0,
            enrollment: 0,
            health: 0,
            complaint: 0,
            other: 0.05,
          },
        },
        money: 0.01,
        health: 0.01,
        complaint: 0.01,
        pickup: 0.01,
        instructs: 0.01,
        grounded: 0.9,
        answers: 0.9,
      };
      const record = (how: string) => (reply: NewReply) =>
        Ref.update(calls, (all) => [...all, [how, reply] as const]).pipe(Effect.as({} as never));
      const inbound = yield* Inbound.Inbound.pipe(
        Effect.provide(
          Inbound.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.mock(TelegramDeskStore)({
                  chats: Effect.succeed([chat]),
                  recent: () => Effect.succeed(heardSoFar),
                }),
                Layer.mock(BotStore.BotStore)({
                  timeZone: Effect.succeed("Europe/Kyiv"),
                  get: () => Effect.undefined,
                  mainBot: Effect.undefined,
                }),
                Layer.mock(Notifications.BotNotifications)({}),
                Layer.mock(Threads.ThreadManagementService)({}),
                Layer.mock(SystemOne.SystemOne)({
                  mode: Effect.succeed("shadow"),
                  decide: (input) => {
                    const veto = vetoes.shift();
                    if (
                      input.operation !== "telegram.veto" ||
                      veto === undefined ||
                      veto === "none"
                    )
                      return Effect.succeedNone;
                    return Effect.succeedSome(
                      veto === "clear" ? clear : { ...clear, health: 0.8 },
                    ) as never;
                  },
                }),
                Layer.mock(TextGeneration.TextGeneration)({
                  generateStructured: (input) =>
                    // oxlint-disable-next-line t3code/no-inline-schema-compile -- the mock decodes with the schema each call passes
                    Schema.decodeEffect(input.outputSchema)({
                      topic: topics.shift() ?? "schedule",
                      needsReply: true,
                      reply: "Добрий день! До 18:00.",
                      why: "Hours note",
                      basis: ["n1"],
                      records: [],
                    }).pipe(Effect.orDie),
                }),
                Layer.mock(Replies)({
                  create: record("card"),
                  auto: record("auto"),
                  autopilot: () =>
                    Effect.sync(() =>
                      Option.some({
                        on,
                        ended: !on,
                        holding: "Відповімо згодом.",
                        fallbackMinutes: 180,
                      }),
                    ),
                  chatFacts: () =>
                    Effect.succeed({ answeredBefore: true, ownerAt: null, autoToday: 0 }),
                }),
                Layer.mock(Memory.BotMemoryStore)({
                  notes: () =>
                    Effect.succeed([
                      {
                        id: "n1",
                        text: "Садок працює з 7:30 до 18:00",
                        status: "fresh",
                        source: { by: "user", at: "2026-11-01T00:00:00.000Z" },
                      },
                    ]),
                }),
              ),
            ),
          ),
        ),
      );
      let at = Date.parse("2026-11-12T15:00:00.000Z");
      const burst = (id: number) =>
        Effect.gen(function* () {
          yield* TestClock.setTime(at);
          const message: TgMessageRow = {
            chatId: 3003,
            messageId: id,
            at: DateTime.formatIso(DateTime.makeUnsafe(at)),
            from: "them",
            senderId: 7,
            senderName: "Оксана",
            text: "До котрої можна забрати Марічку?",
            media: null,
            replyTo: null,
            mentioned: false,
            edited: false,
            forwarded: false,
          };
          heardSoFar.push(message);
          yield* inbound.heard(chat, message, []);
          at += 61_000;
          yield* TestClock.setTime(at);
          yield* inbound.tick;
        });

      vetoes.push("clear");
      yield* burst(1);
      topics.push("payment");
      yield* burst(2);
      vetoes.push("none");
      yield* burst(3);
      vetoes.push("health");
      yield* burst(4);
      // Past autopilot's end the chat is Draft: a plain card, and the veto is not asked.
      on = false;
      vetoes.push("clear");
      yield* burst(5);
      const made = yield* Ref.get(calls);
      assert.deepStrictEqual(
        made.map(([how, reply]) => [how, reply.replyTo, reply.held ?? null]),
        [
          ["auto", 1, null],
          ["card", 2, "topic"],
          ["card", 3, "offline"],
          ["card", 4, "veto"],
          ["card", 5, null],
        ],
      );
      assert.deepStrictEqual(vetoes, ["clear"]);
      // Every reply goes to the chat whose burst it answers, whatever the model wrote.
      assert.isTrue(made.every(([, reply]) => reply.chatId === chat.chatId));
      // A send the vault later refuses becomes a card with the same holding-reply time.
      assert.strictEqual(
        made[0]![1].fallbackAt,
        DateTime.formatIso(
          DateTime.makeUnsafe(Date.parse("2026-11-12T15:01:01.000Z") + 3 * 3_600_000),
        ),
      );
      assert.strictEqual(
        made[1]![1].fallbackAt,
        DateTime.formatIso(
          DateTime.makeUnsafe(Date.parse("2026-11-12T15:02:02.000Z") + 3 * 3_600_000),
        ),
      );
    }).pipe(
      Effect.provide(
        Records.layer.pipe(
          Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
          Layer.provideMerge(Config.layerTest(process.cwd(), { prefix: "inbound-auto" })),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);
