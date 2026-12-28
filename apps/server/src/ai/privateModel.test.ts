import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Stream from "effect/Stream";
import { PrivateModel } from "../privateChat/PrivateModel.ts";
import { AiConnections } from "./AiConnections.ts";
import { AiError } from "./AiError.ts";
import { AiStore } from "./AiStore.ts";
import * as AiPrivateModel from "./privateModel.ts";

const target = {
  connectionId: "workshop",
  name: "Workshop",
  api: "openai" as const,
  scheme: "http" as const,
  host: "workshop.example",
  port: 8000,
  address: "192.168.1.20", // leak-scan: allow
  basePath: "/v1",
  key: undefined,
  local: true,
  readsPictures: (model: string) => Effect.succeed(model === "oak-27b"),
  stillHolds: Effect.andThen(Effect.logWarning("A key was held back."), Effect.die("broken")),
};
const lines: Array<unknown> = [];
const local = {
  id: "local",
  choice: { connectionId: "workshop", model: "oak-27b", effort: "high" },
  modelId: "oak-27b",
  modelName: "Oak 27B",
};
const chosen = (effort: string, asPrivate: string | null, found: typeof target | AiError) =>
  Effect.flatMap(PrivateModel, (model) => model.chosen).pipe(
    Effect.provide(
      AiPrivateModel.layer.pipe(
        Layer.provide(
          Layer.merge(
            Layer.mock(AiStore)({
              file: Effect.succeed({
                presets: [{ ...local, choice: { ...local.choice, effort } }],
                usedFor: { private: asPrivate },
              } as never),
            }),
            Layer.mock(AiConnections)({
              privateTarget: () => ("code" in found ? Effect.fail(found) : Effect.succeed(found)),
              changes: Stream.empty,
            }),
          ),
        ),
      ),
    ),
  );

it.effect("private chat gets the preset chosen for it, or why it can't have it", () =>
  Effect.gen(function* () {
    assert.isUndefined(yield* chosen("high", null, target));
    const found = yield* chosen("high", "local", target);
    assert.deepInclude(found, {
      connectionName: "Workshop",
      model: "oak-27b",
      modelName: "Oak 27B",
      pictures: true,
      address: "192.168.1.20", // leak-scan: allow
      local: true,
      reasoningEffort: "high",
    });
    // A server may list it written backwards.
    assert.isTrue(found!.isChosen("claude-fable-5-dd-b72-kao"));
    // A log line would tell when somebody wrote.
    const capture = Logger.layer([Logger.make(({ message }) => void lines.push(message))]);
    assert.strictEqual(yield* found!.stillHolds.pipe(Effect.provide(capture)), false);
    assert.lengthOf(lines, 0);
    assert.isUndefined((yield* chosen("none", "local", target))?.reasoningEffort);

    const refusals = [
      [new AiError({ code: "not_local" }), "not_local", "workshop"],
      [new AiError({ code: "unknown_item" }), "not_local", "workshop"],
      [new AiError({ code: "model_down", subject: "Workshop" }), "down", "Workshop"],
    ] as const;
    for (const [error, reason, connectionName] of refusals)
      assert.deepInclude(yield* Effect.flip(chosen("high", "local", error)), {
        reason,
        connectionName,
      });
  }),
);
