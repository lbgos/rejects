import type {
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Projections from "../orchestration-v2/ProjectionStore.ts";
import { USER_STOP_REASON } from "../orchestration-v2/RunExecutionService.ts";
import * as BotStore from "./BotStore.ts";
import * as RunCards from "./RunCards.ts";

const AT = "2026-12-28T10:00:00.000Z";

/** RunCards over made-up runs, for the stores that attach their cards to it. */
export const makeTestRuns = (
  proposals: Pick<BotStore.BotStore["Service"], "onboarding" | "updateOnboarding"> = {
    onboarding: Effect.succeed({}),
    updateOnboarding: () => Effect.succeed({}),
  },
) => {
  const runs: Array<Pick<OrchestrationV2Run, "id" | "threadId" | "status" | "completedAt">> = [];
  const stops: Array<Pick<OrchestrationV2TurnItem, "runId" | "startedAt"> & { message: string }> =
    [];
  const world = {
    /** What the bot list was told to show. */
    previews: [] as Array<string>,
    /** The stored runs cannot be read, or only this one. */
    broken: false as boolean | string,
    /** The service itself, once its layer is built. */
    cards: undefined as unknown as RunCards.RunCards["Service"],
    /** Runs once, after the next look for a stop has its answer and before the caller gets it. */
    afterLook: undefined as Effect.Effect<void> | undefined,
    start: (threadId: string, runId: string) => {
      runs.push({
        id: runId as RunId,
        threadId: threadId as ThreadId,
        status: "running",
        completedAt: null,
      });
    },
    end: (runId: string, status: OrchestrationV2Run["status"], at = AT) => {
      const index = runs.findIndex((run) => run.id === runId);
      runs[index] = { ...runs[index]!, status, completedAt: DateTime.makeUnsafe(at) };
    },
    stop: (runId: string, { at = AT, reason = USER_STOP_REASON } = {}) => {
      stops.push({
        runId: runId as RunId,
        startedAt: DateTime.makeUnsafe(at),
        message: reason,
      });
    },
  };
  const layer = Layer.effect(
    RunCards.RunCards,
    Effect.tap(RunCards.RunCards, (cards) => Effect.sync(() => void (world.cards = cards))),
  ).pipe(
    Layer.provide(RunCards.layer),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(BotStore.BotStore)({
          ...proposals,
          preview: (_id, text) => Effect.sync(() => void world.previews.push(text) as never),
        }),
        Layer.mock(Projections.ProjectionStoreV2)({
          getThreadRecords: (threadId, fields, filter) =>
            Effect.gen(function* () {
              if (world.broken === true || filter?.runIds?.some((id) => id === world.broken))
                return yield* new Projections.ProjectionStoreReadError({
                  threadId,
                  cause: "made up",
                });
              const records = {
                messages: [],
                runs: runs
                  .map((run, ordinal) => ({ ...run, ordinal }))
                  .filter(
                    (run) =>
                      run.threadId === threadId && filter?.runIds?.includes(run.id) !== false,
                  ),
                turnItems: stops
                  .filter((stop) => filter?.turnItemRunIds?.includes(stop.runId) !== false)
                  .map((stop) => ({ ...stop, type: "run_interrupt_request" })),
              } as never;
              const { afterLook } = world;
              if (afterLook && (fields as ReadonlyArray<string>).includes("turnItems")) {
                world.afterLook = undefined;
                yield* afterLook;
              }
              return records;
            }),
        }),
      ),
    ),
  );
  return { world, layer };
};
