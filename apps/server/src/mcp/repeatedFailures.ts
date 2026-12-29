import type { RunId, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { McpSchema } from "effect/ai";

import * as BotStore from "../bots/BotStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";

/** How often one call, and one tool with whatever input, may fail the same way. */
const SAME_INPUT = 2;
const ANY_INPUT = 4;
/** A refused tool may be asked again this long after its last failure: the cause can pass. */
const FORGET_MS = 60_000;

/** The failures of one tool in one run that came one after the other with the same error. */
interface Streak {
  readonly runId: RunId;
  readonly error: string;
  total: number;
  at: number;
  readonly inputs: Map<string, number>;
}

/** The arguments as one string, whatever order their keys came in. */
const inputOf = (payload: unknown) =>
  JSON.stringify(payload, (_, value: unknown) =>
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).toSorted(([a], [b]) => a.localeCompare(b)))
      : value,
  ) ?? "";

const isToolResult = Schema.is(McpSchema.CallToolResult);

const refusal = (message: string) =>
  new McpSchema.CallToolResult({
    isError: true,
    structuredContent: { error: { message } },
    content: [{ type: "text", text: message }],
  });

/** Why a call is not run, if it is not. */
const refusalOf = (tool: string, streak: Streak, input: string) => {
  if (streak.total >= ANY_INPUT)
    return refusal(
      `${tool} was not run: it keeps failing with the same error. Leave it for now: tell the user, or go on without it.`,
    );
  if ((streak.inputs.get(input) ?? 0) >= SAME_INPUT)
    return refusal(
      `${tool} was not run: this same call already failed twice with the same error. Do not repeat it; tell the user now or try something else.`,
    );
  return undefined;
};

/**
 * A bot's tool that keeps failing the same way in one run is not run for a while: the instructions
 * say so, and models still loop. Gives the wrapper for one registration's handlers, with its counts in
 * memory; `McpHttpServer` puts it on each tool it registers.
 */
export const makeFailureLimit = Effect.gen(function* () {
  const bots = yield* Effect.serviceOption(BotStore.BotStore);
  const threads = yield* Effect.serviceOption(ThreadManagementService.ThreadManagementService);
  if (Option.isNone(bots) || Option.isNone(threads)) return undefined;
  const failed = new Map<string, Streak>();

  const activeRun = Effect.fnUntraced(
    function* (threadId: ThreadId) {
      if ((yield* bots.value.owner(threadId)) === undefined) return undefined;
      return (yield* threads.value.getThreadShell(threadId))?.activeRunId ?? undefined;
    },
    // An unreadable thread limits nothing.
    Effect.orElseSucceed(() => undefined),
  );

  return <P, A, E, R>(tool: string, handle: (payload: P) => Effect.Effect<A, E, R>) =>
    // Untraced: the call already has its tool span.
    Effect.fnUntraced(function* (payload: P) {
      const thread = Option.getOrUndefined(
        yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext),
      )?.thread;
      if (!thread) return yield* handle(payload);
      const key = `${thread.threadId}\n${tool}`;
      const input = inputOf(payload);
      const last = failed.get(key);
      // Looked at before the call only: a tool that fails after a long wait still counts.
      if (last && (yield* Clock.currentTimeMillis) - last.at >= FORGET_MS) failed.delete(key);
      const before = failed.get(key);
      const refused = before && refusalOf(tool, before, input);
      if (refused && before.runId === (yield* activeRun(thread.threadId))) return refused;
      const count = Effect.fnUntraced(function* (error: string | undefined) {
        if (error === undefined) return void failed.delete(key);
        const runId = yield* activeRun(thread.threadId);
        if (runId === undefined) return;
        const at = yield* Clock.currentTimeMillis;
        // No yield from here on: calls that end together each count.
        const last = failed.get(key);
        const streak: Streak =
          last?.runId === runId && last.error === error
            ? last
            : { runId, error, total: 0, at, inputs: new Map() };
        streak.total += 1;
        streak.at = at;
        streak.inputs.set(input, (streak.inputs.get(input) ?? 0) + 1);
        failed.set(key, streak);
      });
      return yield* handle(payload).pipe(
        Effect.tapError((error) => count(String(error))),
        Effect.tap((result) =>
          isToolResult(result)
            ? count(
                result.isError
                  ? JSON.stringify([result.content, result.structuredContent])
                  : undefined,
              )
            : Effect.void,
        ),
      );
    });
});
