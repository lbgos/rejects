import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import * as Notifications from "../bots/BotNotifications.ts";
import * as BotStore from "../bots/BotStore.ts";
import * as Records from "../bots/Records.ts";
import * as Config from "../config.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import Migration093 from "../persistence/Migrations/093_TelegramDesk.ts";
import Migration094 from "../persistence/Migrations/094_TelegramLearn.ts";
import * as SystemOne from "../systemOne/SystemOne.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as Inbound from "./Inbound.ts";
import { TelegramDeskStore } from "./TelegramDeskStore.ts";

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
