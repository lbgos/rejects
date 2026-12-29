import {
  BOT_BRIDGE_ENDPOINTS,
  BOT_MEMORY_NOTES_MAX,
  BOTS_ENDPOINTS,
  BOTS_OFF_MESSAGE,
  BOTS_SETUP_WITH_CHOICE,
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  STUCK_CONTROL_ENDPOINT,
  TAB_TRANSITION_ENDPOINT,
  editNote,
  MEMORY_NOTES_MAX,
  setReaction,
  type AuthEnvironmentScope,
  type BotDreamRun,
  type ThreadId,
} from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  HttpIncomingMessage,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
  HttpServerRespondable,
} from "effect/http";
import { authenticateHttpScope, authenticateHttpSession, requireHttpScopes } from "../auth/http.ts";
import { AiError } from "../ai/AiError.ts";
import { refusal } from "../ai/http.ts";
import * as WebPush from "../push/WebPush.ts";
import * as BotBridge from "./BotBridge.ts";
import * as Bots from "./BotService.ts";
import * as BotMemoryStore from "./BotMemoryStore.ts";
import * as BotSetup from "./BotSetup.ts";
import * as BotStore from "./BotStore.ts";
import { BotSwitch } from "./BotSwitch.ts";
import * as BotComputer from "./BotComputer.ts";
import * as BotRecordings from "./BotRecordings.ts";
import * as BotNotifications from "./BotNotifications.ts";
import * as BotDreams from "./BotDreams.ts";
import * as LinkPreviews from "./LinkPreviews.ts";
import * as StuckControls from "./StuckControls.ts";
import { BotSandbox } from "./BotSandbox.ts";
import * as BotSigns from "./BotSigns.ts";
import { collectReadiness } from "./readiness.ts";
import * as ServerConfig from "../config.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import type { HttpClient } from "effect/http";
const failure = (status: number, message: string) =>
  HttpServerResponse.jsonUnsafe({ error: { message } }, { status });

const botsOff = HttpServerResponse.jsonUnsafe(
  { error: { code: "bots_off", message: BOTS_OFF_MESSAGE } },
  { status: 403 },
);

type Endpoint<P extends Schema.Top, S extends Schema.Top> = {
  readonly path: HttpRouter.PathInput;
  readonly payload: P;
  readonly success: S;
  readonly scope: AuthEnvironmentScope;
};
type RouteError = { readonly _tag: string; readonly message: string; readonly reason?: string };

/** `scopes` are the caller's, for handlers that do more for a client that may write. */
export const routeWithScopes = <P extends Schema.Top, S extends Schema.Top, E extends RouteError>(
  endpoint: Endpoint<P, S>,
  handle: (
    payload: P["Type"],
    scopes: ReadonlyArray<AuthEnvironmentScope>,
  ) => Effect.Effect<S["Type"], E>,
) => {
  const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(endpoint.payload));
  const encode = Schema.encodeEffect(endpoint.success);
  return HttpRouter.add(
    "POST",
    endpoint.path,
    Effect.gen(function* () {
      const session = yield* authenticateHttpScope(endpoint.scope);
      const request = yield* HttpServerRequest.HttpServerRequest;
      const body = yield* request.text.pipe(Effect.option);
      if (Option.isNone(body)) return failure(400, "Could not read the request body.");
      const payload = yield* decode(body.value).pipe(Effect.option);
      if (Option.isNone(payload)) return failure(400, "Invalid request payload.");
      const result = yield* handle(payload.value, session.scopes).pipe(Effect.result);
      if (result._tag === "Failure") {
        if (result.failure._tag === "BotsOffError") return botsOff;
        return failure(500, result.failure.message);
      }
      const encoded = yield* encode(result.success).pipe(Effect.option);
      if (Option.isNone(encoded)) return failure(500, "Could not encode the response.");
      return HttpServerResponse.jsonUnsafe(encoded.value);
    }).pipe(
      Effect.catchTags({
        EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
        EnvironmentInternalError: HttpServerRespondable.toResponse,
        EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
      }),
    ),
  );
};

/** Calls `handle` with the payload alone, so a point-free method's optional parameters stay unset. */
export const route = <P extends Schema.Top, S extends Schema.Top, E extends RouteError>(
  endpoint: Endpoint<P, S>,
  handle: (payload: P["Type"]) => Effect.Effect<S["Type"], E>,
) => routeWithScopes(endpoint, (payload) => handle(payload));

const decodeSetup = Schema.decodeUnknownEffect(Schema.fromJsonString(BOTS_ENDPOINTS.setup.payload));
const decodeSetupWithChoice = Schema.decodeUnknownEffect(
  Schema.fromJsonString(BOTS_SETUP_WITH_CHOICE.payload),
);
const decodeAnyChoice = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ choice: Schema.Unknown })),
);

const SETUP_MAX_BYTES = 16_000;

/** One path, two callers: with a `choice` it writes a preset, so it asks for the scopes of one. */
export const setupRoute = (setup: BotSetup.BotSetup["Service"]) =>
  HttpRouter.add(
    "POST",
    BOTS_ENDPOINTS.setup.path,
    Effect.gen(function* () {
      // Which scope it needs is in the body, and nobody without a session gets it read.
      const session = yield* authenticateHttpSession();
      const request = yield* HttpServerRequest.HttpServerRequest;
      const body = yield* request.text.pipe(
        Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(SETUP_MAX_BYTES)),
        Effect.orElseSucceed(() => ""),
      );
      if (Option.isNone(yield* decodeAnyChoice(body).pipe(Effect.option))) {
        yield* requireHttpScopes(session, [BOTS_ENDPOINTS.setup.scope]);
        const payload = yield* decodeSetup(body).pipe(Effect.option);
        if (Option.isNone(payload)) return failure(400, "Invalid request payload.");
        return HttpServerResponse.jsonUnsafe(yield* setup.setup(payload.value));
      }
      yield* requireHttpScopes(session, [BOTS_SETUP_WITH_CHOICE.scope, AuthProvidersManageScope]);
      const payload = yield* decodeSetupWithChoice(body).pipe(Effect.option);
      if (Option.isNone(payload)) return refusal(new AiError({ code: "invalid" }));
      return HttpServerResponse.jsonUnsafe(yield* setup.setupWithChoice(payload.value));
    }).pipe(
      Effect.catchTags({
        BotsOffError: () => Effect.succeed(botsOff),
        BotServiceError: ({ message }) => Effect.succeed(failure(500, message)),
        BotStoreError: ({ message }) => Effect.succeed(failure(500, message)),
        AiError: (error) => Effect.succeed(refusal(error)),
        AiChangedElsewhereError: (error) => Effect.succeed(refusal(error)),
        AiStoreUnreadableError: (error) => Effect.succeed(refusal(error)),
        AiStoreWriteError: (error) => Effect.succeed(refusal(error)),
        EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
        EnvironmentInternalError: HttpServerRespondable.toResponse,
        EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
      }),
    ),
  );

/** A note request names the user's notes (no thread), a bot's own, or a memory group's. */
const noteScope = (
  threadId: ThreadId | null,
  group: string | undefined,
): BotMemoryStore.MemoryScope =>
  group === undefined ? (threadId ?? "you") : BotMemoryStore.groupScope(group);

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const push = yield* WebPush.WebPush;
    const bots = yield* Bots.BotService;
    const setup = yield* BotSetup.BotSetup;
    const signs = yield* BotSigns.BotSigns;
    const botStore = yield* BotStore.BotStore;
    const memory = yield* BotMemoryStore.BotMemoryStore;
    const dreams = yield* BotDreams.BotDreams;
    const computer = yield* BotComputer.BotComputer;
    const recordings = yield* BotRecordings.BotRecordings;
    const notifications = yield* BotNotifications.BotNotifications;
    const bridge = yield* BotBridge.BotBridge;
    const previews = yield* LinkPreviews.LinkPreviews;
    const stuck = yield* StuckControls.StuckControls;
    const sandbox = yield* BotSandbox;
    const botSwitch = yield* BotSwitch;
    const tasks = yield* ScheduledTaskService.ScheduledTaskService;
    const config = yield* ServerConfig.ServerConfig;
    const readinessContext = yield* Effect.context<
      FileSystem.FileSystem | Path.Path | HttpClient.HttpClient
    >();
    return Layer.mergeAll(
      route(
        {
          path: "/api/push/key",
          payload: Schema.Struct({}),
          success: Schema.Struct({ key: Schema.String }),
          scope: AuthOrchestrationOperateScope,
        },
        () => push.key.pipe(Effect.map((key) => ({ key }))),
      ),
      route(
        {
          path: "/api/push/subscribe",
          payload: WebPush.Subscription,
          success: Schema.Struct({}),
          scope: AuthOrchestrationOperateScope,
        },
        (input) => push.subscribe(input).pipe(Effect.as({})),
      ),
      route(
        {
          path: "/api/push/unsubscribe",
          payload: Schema.Struct({ endpoint: Schema.String }),
          success: Schema.Struct({}),
          scope: AuthOrchestrationOperateScope,
        },
        ({ endpoint }) => push.unsubscribe(endpoint).pipe(Effect.as({})),
      ),
      routeWithScopes(BOTS_ENDPOINTS.list, ({ viewing, left, client = "", timeZone }, scopes) =>
        Effect.all([
          viewing ? notifications.seen(viewing, true, client) : Effect.void,
          left ? notifications.seen(left, false, client) : Effect.void,
          // A viewer that cannot set preferences cannot pin the zone either.
          timeZone && scopes.includes(BOTS_ENDPOINTS.setPreferences.scope)
            ? botStore.seedTimeZone(timeZone).pipe(Effect.ignore({ log: true }))
            : Effect.void,
        ]).pipe(
          Effect.andThen(
            Effect.all({
              list: botStore.list.pipe(Effect.flatMap(signs.describe)),
              runs: dreams.runs.pipe(Effect.orElseSucceed((): ReadonlyArray<BotDreamRun> => [])),
              on: botSwitch.enabled,
              // Left out when unreadable, so no reader takes a failure for "none".
              schedules: tasks.countByThread.pipe(Effect.orElseSucceed(() => null)),
            }),
          ),
          Effect.flatMap(({ list, runs, on, schedules }) =>
            memory.counts.pipe(
              Effect.orElseSucceed(() => new Map<string, number>()),
              Effect.map((counts) =>
                list.map((bot) => ({
                  ...bot,
                  noteCount: counts.get(bot.threadId) ?? 0,
                  dreams: runs.filter((run) => run.threadId === bot.threadId),
                  ...(schedules === null ? {} : { schedules: schedules.get(bot.threadId) ?? 0 }),
                  ...(on ? {} : { off: true }),
                })),
              ),
            ),
          ),
        ),
      ),
      route(BOTS_ENDPOINTS.create, bots.create),
      route(BOTS_ENDPOINTS.preferences, () => botStore.preferences),
      route(BOTS_ENDPOINTS.setPreferences, botStore.setPreferences),
      setupRoute(setup),
      route(BOTS_ENDPOINTS.readiness, () =>
        sandbox.state.pipe(
          Effect.flatMap((state) => collectReadiness(config, state)),
          Effect.provide(readinessContext),
        ),
      ),
      route(BOTS_ENDPOINTS.proposal, () => setup.proposal),
      route(BOTS_ENDPOINTS.approveProposal, ({ proposalId, nonce, messageId }) =>
        botSwitch.hold(setup.approve(proposalId, nonce, messageId)).pipe(Effect.as({})),
      ),
      route(BOTS_ENDPOINTS.releaseProposal, ({ proposalId }) =>
        setup.release(proposalId).pipe(Effect.as({})),
      ),
      route(BOTS_ENDPOINTS.update, bots.update),
      route(BOTS_ENDPOINTS.notes, ({ threadId, group, ...request }) =>
        memory.page(noteScope(threadId, group), request),
      ),
      route(BOTS_ENDPOINTS.setLocalNetwork, ({ threadId, localNetwork }) =>
        bots.setLocalNetwork(threadId, localNetwork),
      ),
      route(BOTS_ENDPOINTS.setSharedMemory, ({ threadId, sharedMemory }) =>
        botStore.edit(threadId, ({ sharedMemory: _previous, ...current }) =>
          sharedMemory === null ? current : { ...current, sharedMemory },
        ),
      ),
      route(BOTS_ENDPOINTS.editNote, ({ threadId, group, id, text }) =>
        Effect.gen(function* () {
          const scope = noteScope(threadId, group);
          if (group === undefined && threadId !== null && !(yield* botStore.get(threadId)))
            return yield* new BotStore.BotStoreError({ operation: "missing" });
          const at = DateTime.formatIso(yield* DateTime.now);
          const max = scope === "you" ? MEMORY_NOTES_MAX : BOT_MEMORY_NOTES_MAX;
          // Forgetting a note is the user's word: it is deleted, not retired.
          yield* memory.edit(scope, (notes) => editNote(notes, id, text, at, max), {
            remove: "delete",
          });
          return {};
        }),
      ),
      route(BOTS_ENDPOINTS.setNote, ({ threadId, group, id, pinned, retired }) =>
        memory.setNote(noteScope(threadId, group), id, { pinned, retired }).pipe(Effect.as({})),
      ),
      route(BOTS_ENDPOINTS.dreams, () => dreams.state),
      route(BOTS_ENDPOINTS.setDreams, (change) => dreams.set(change)),
      route(BOTS_ENDPOINTS.dreamNow, () => dreams.runNow),
      route(BOTS_ENDPOINTS.undoDream, ({ id }) => dreams.undo(id)),
      route(BOTS_ENDPOINTS.linkPreview, ({ url }) => previews.preview(url)),
      route(BOTS_ENDPOINTS.mute, ({ threadId, muted }) =>
        botStore.edit(threadId, ({ muted: _muted, ...current }) =>
          muted ? { ...current, muted } : current,
        ),
      ),
      route(BOTS_ENDPOINTS.react, ({ threadId, messageId, emoji }) =>
        botStore.edit(threadId, (current) => ({
          ...current,
          reactions: setReaction(current.reactions, messageId, emoji),
        })),
      ),
      route(BOTS_ENDPOINTS.read, ({ threadId, notifiedAt }) =>
        botStore.markRead(threadId, notifiedAt).pipe(Effect.as({})),
      ),
      route(BOTS_ENDPOINTS.unread, ({ threadId }) =>
        botStore.markUnread(threadId).pipe(Effect.as({})),
      ),
      route(BOTS_ENDPOINTS.clear, ({ threadId }) => bots.clear(threadId)),
      route(BOTS_ENDPOINTS.delete, ({ threadId }) => bots.remove(threadId).pipe(Effect.as({}))),
      route(BOTS_ENDPOINTS.computerControl, ({ threadId, active }) =>
        computer.control(threadId, active).pipe(Effect.as({})),
      ),
      route(BOTS_ENDPOINTS.computerInput, ({ threadId, input }) =>
        computer.input(threadId, input).pipe(Effect.as({})),
      ),
      route(BOTS_ENDPOINTS.screen, ({ threadId }) => computer.screen(threadId)),
      route(BOTS_ENDPOINTS.recordings, ({ threadId }) => recordings.list(threadId)),
      route(BOTS_ENDPOINTS.recordingImage, ({ threadId, id, step }) =>
        recordings.image(threadId, id, step).pipe(Effect.map((image) => ({ image }))),
      ),
      route(BOTS_ENDPOINTS.computerStop, ({ threadId, reset }) =>
        computer.stop(threadId, { reset }).pipe(Effect.as({})),
      ),
      route(BOT_BRIDGE_ENDPOINTS.state, () => bridge.state),
      route(BOT_BRIDGE_ENDPOINTS.grant, (input) => bridge.grant(input).pipe(Effect.as({}))),
      route(BOT_BRIDGE_ENDPOINTS.decide, (input) =>
        input.approve ? botSwitch.hold(bridge.decide(input)) : bridge.decide(input),
      ),
      route(STUCK_CONTROL_ENDPOINT, stuck.report),
      route(TAB_TRANSITION_ENDPOINT, (report) =>
        Effect.logInfo(`tab-transition ${JSON.stringify(report)}`).pipe(Effect.as({})),
      ),
    );
  }),
).pipe(Layer.provide(LinkPreviews.layer));
