import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { PrivateModel, PrivateTargetError } from "../privateChat/PrivateModel.ts";
import { AiConnections } from "./AiConnections.ts";
import { AiStore } from "./AiStore.ts";

const NO_REASONING = ["none", "off"];

/** Private chat's model: the preset under Used for, at its connection's checked address. */
const make = Effect.gen(function* () {
  const store = yield* AiStore;
  const connections = yield* AiConnections;

  return PrivateModel.of({
    chosen: Effect.gen(function* () {
      const { presets, usedFor } = yield* store.file;
      const preset = presets.find(({ id }) => id === usedFor.private);
      if (preset === undefined) return undefined;
      const { connectionId, effort } = preset.choice;
      const {
        api: _api,
        name,
        ...target
      } = yield* connections.privateTarget(connectionId).pipe(
        Effect.mapError(
          ({ code, subject }) =>
            new PrivateTargetError({
              reason: code === "model_down" ? "down" : "not_local",
              connectionName: subject ?? connectionId,
            }),
        ),
      );
      return {
        ...target,
        connectionName: name,
        modelName: preset.modelName,
        model: preset.modelId,
        // No model list says yet whether a model reads pictures.
        pictures: false,
        sampling: {},
        reasoningEffort:
          effort === undefined || NO_REASONING.includes(effort.toLowerCase()) ? undefined : effort,
        stillHolds: target.stillHolds.pipe(
          Effect.catchCause(() => Effect.succeed(false)),
          Effect.withTracerEnabled(false),
        ),
      };
      // Even the time of a span would tell of a chat.
    }).pipe(Effect.withTracerEnabled(false)),
    speakLocal: Effect.gen(function* () {
      const { speak } = yield* store.file;
      return speak !== null && (yield* connections.privateTarget(speak.connectionId)).local;
    }).pipe(
      Effect.orElseSucceed(() => false),
      Effect.withTracerEnabled(false),
    ),
    changes: connections.changes,
  });
});

export const layer = Layer.effect(PrivateModel, make);
