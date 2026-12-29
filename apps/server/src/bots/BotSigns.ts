import type {
  BotSummary,
  MessageId,
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2TurnItem,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { resolveT3McpToolName } from "@t3tools/shared/t3McpToolPresentation";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { USER_STOP_REASON } from "../orchestration-v2/RunExecutionService.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import { chatLanguage, type ChatLanguage } from "./language.ts";
import * as Store from "./BotStore.ts";

/** How long the owner sees nothing before a sign, and how long one stays before it changes. */
const SIGN_MS = 15_000;

// Fixed phrases only: nothing a tool was given or returned ever goes into a sign.
const PHRASES = {
  thinking: { en: "Still thinking", ru: "Еще думаю", uk: "Ще думаю" },
  working: { en: "Working on it", ru: "Работаю над этим", uk: "Працюю над цим" },
  search: { en: "Searching the web", ru: "Ищу в интернете", uk: "Шукаю в інтернеті" },
  page: { en: "Reading a page", ru: "Читаю страницу", uk: "Читаю сторінку" },
  browser: { en: "Using the browser", ru: "Работаю в браузере", uk: "Працюю в браузері" },
  computer: { en: "Using the computer", ru: "Работаю на компьютере", uk: "Працюю на комп'ютері" },
  command: { en: "Running a command", ru: "Выполняю команду", uk: "Виконую команду" },
  files: { en: "Working with files", ru: "Работаю с файлами", uk: "Працюю з файлами" },
  mail: { en: "Checking mail", ru: "Смотрю почту", uk: "Дивлюся пошту" },
  messages: { en: "Reading messages", ru: "Читаю сообщения", uk: "Читаю повідомлення" },
  notes: { en: "Checking notes", ru: "Смотрю заметки", uk: "Дивлюся нотатки" },
  chats: { en: "Checking the T3 chats", ru: "Проверяю чаты T3", uk: "Перевіряю чати T3" },
  helper: { en: "Waiting for a helper", ru: "Жду помощника", uk: "Чекаю на помічника" },
  video: { en: "Reading a video", ru: "Разбираю видео", uk: "Розбираю відео" },
  chart: { en: "Drawing a chart", ru: "Рисую график", uk: "Малюю графік" },
  music: { en: "Looking for music", ru: "Ищу музыку", uk: "Шукаю музику" },
  schedule: { en: "Checking the schedule", ru: "Смотрю расписание", uk: "Дивлюся розклад" },
  asking: { en: "Asking {name}", ru: "Спрашиваю у {name}", uk: "Питаю у {name}" },
} satisfies Record<string, Record<ChatLanguage, string>>;
type Kind = keyof typeof PHRASES;

const TOOL_KINDS: ReadonlyArray<readonly [RegExp, Kind]> = [
  [/^web_search$/, "search"],
  [/^web_read$/, "page"],
  [/^(web_browse|computer_browser)$/, "browser"],
  [/^computer_desktop$/, "computer"],
  [/^(computer_shell|lab_shell)$/, "command"],
  [/^(mail_|gmail_)/, "mail"],
  [/^(slack_|tg_|inbox_alerts$)/, "messages"],
  [/^(memory_search|update_memory|cortex_|record_)/, "notes"],
  [/^bridge_/, "chats"],
  [/^(delegate_task|task_status)$/, "helper"],
  [/^video_transcript$/, "video"],
  [/^html_/, "chart"],
  [/^music_/, "music"],
  [/(^|_)scheduled?_task/, "schedule"],
];
const ASKS_A_THREAD = /^t3_thread_(send|wait|read)$/;
// What these leave behind shows in the chat, so it counts as the owner's sign.
const SHOWS = new Set([
  "status",
  "html_render",
  "share_file",
  "offer_replies",
  "show_ui",
  "request_login",
  "connect_account",
  "propose_bots",
]);
// Not "waiting": the answer is there and only its checkpoint is still being saved.
const ACTIVE = new Set(["starting", "running"]);
const GOING = new Set(["pending", "running", "waiting"]);

interface Step {
  readonly kind: Kind;
  /** The bot asked, when the step is a question to one. */
  readonly name?: string;
}

interface Watched {
  readonly runId: RunId;
  readonly language: ChatLanguage;
  /** The owner's messages already counted: the one that started the run and those that joined. */
  readonly heard: Set<MessageId>;
  /** When the owner last got something to see. */
  since: number;
  shown: { readonly text: string; readonly at: number } | undefined;
  /** Tool calls under way, oldest first. */
  readonly steps: Map<string, Step>;
  /** Cards and questions that wait for the owner: nothing to say then. */
  readonly waits: Set<string>;
}

/** The owner's own words: not a schedule, a wake, another agent or the server's `bots:` messages. */
const fromOwner = (message: OrchestrationV2ConversationMessage) =>
  message.createdBy === "user" &&
  message.creationSource !== "mcp" &&
  message.scheduledTaskId === undefined &&
  message.senderThreadId === undefined &&
  message.linkedSender === undefined &&
  !message.id.startsWith("bots:");

export class BotSigns extends Context.Service<
  BotSigns,
  {
    readonly observe: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
    /** The line that stands for a silent run now, if the chat needs one. */
    readonly sign: (threadId: ThreadId) => Effect.Effect<string | undefined>;
    /** The bot list with `doing` on each bot whose chat needs a sign. */
    readonly describe: (
      bots: ReadonlyArray<BotSummary>,
    ) => Effect.Effect<ReadonlyArray<BotSummary>>;
  }
>()("t3/bots/BotSigns") {}

const make = Effect.gen(function* () {
  const bots = yield* Store.BotStore;
  const threads = yield* Threads.ThreadManagementService;
  // Only the bots' own chats are watched: wakes, workers and hidden threads are no bot's id.
  // Untraced below: these run for every thread event.
  const watched = new Map<ThreadId, Watched>();
  // Each run is judged once, watched or not: its updates keep coming.
  const judged = new Map<ThreadId, RunId>();

  const start = Effect.fnUntraced(function* (
    threadId: ThreadId,
    runId: RunId,
    userMessageId: MessageId,
  ) {
    if ((yield* bots.get(threadId)) === undefined) return;
    const { messages } = yield* threads.getThreadRecords(threadId, ["messages"], {
      messageRoles: ["user"],
      turnItemTypes: [],
    });
    const asked = messages.find((message) => message.id === userMessageId);
    if (!asked || !fromOwner(asked)) return;
    watched.set(threadId, {
      runId,
      language: chatLanguage(messages),
      heard: new Set([userMessageId]),
      since: yield* Clock.currentTimeMillis,
      shown: undefined,
      steps: new Map(),
      waits: new Set(),
    });
  });

  const stepOf = Effect.fnUntraced(function* (
    name: string,
    input: unknown,
  ): Effect.fn.Return<Step> {
    if (ASKS_A_THREAD.test(name)) {
      const target =
        typeof input === "object" && input !== null && "threadId" in input
          ? input.threadId
          : undefined;
      const bot = typeof target === "string" ? yield* bots.get(target as ThreadId) : undefined;
      return bot ? { kind: "asking", name: bot.name } : { kind: "working" };
    }
    return { kind: TOOL_KINDS.find(([pattern]) => pattern.test(name))?.[1] ?? "working" };
  });

  const see = Effect.fnUntraced(function* (run: Watched, item: OrchestrationV2TurnItem) {
    const now = yield* Clock.currentTimeMillis;
    const going = GOING.has(item.status);
    const visible = () => {
      run.since = now;
      run.shown = undefined;
    };
    const step = (value: Step) => {
      if (going) run.steps.set(item.id, value);
      else run.steps.delete(item.id);
    };
    switch (item.type) {
      case "assistant_message":
        if (item.text.trim()) visible();
        return;
      case "secret_request":
      case "approval_request":
      case "user_input_request":
        if (going) run.waits.add(item.id);
        else if (run.waits.delete(item.id)) visible();
        return;
      case "command_execution":
        return step({ kind: "command" });
      case "file_change":
      case "file_search":
        return step({ kind: "files" });
      case "web_search":
        return step({ kind: "search" });
      case "subagent":
        return step({ kind: "helper" });
      case "dynamic_tool": {
        const name = resolveT3McpToolName(item.toolName ?? "") ?? item.toolName ?? "";
        if (SHOWS.has(name)) {
          if (item.status === "completed") visible();
          return;
        }
        if (!going) return void run.steps.delete(item.id);
        // A running call reports again and again; its step stays the one first read.
        if (!run.steps.has(item.id)) run.steps.set(item.id, yield* stepOf(name, item.input));
        return;
      }
    }
  });

  const observe = Effect.fnUntraced(
    function* (event: OrchestrationV2DomainEvent) {
      if (event.type === "run.updated") {
        const run = event.payload;
        const seen = judged.get(event.threadId) === run.id;
        if (!ACTIVE.has(run.status)) {
          if (!seen) return;
          judged.delete(event.threadId);
          watched.delete(event.threadId);
        } else if (!seen) {
          judged.set(event.threadId, run.id);
          watched.delete(event.threadId);
          yield* start(event.threadId, run.id, run.userMessageId);
        }
      } else if (event.type === "message.updated") {
        // The owner writing into the run waits from those words on.
        const message = event.payload;
        const run = watched.get(event.threadId);
        if (!run || message.runId !== run.runId || run.heard.has(message.id)) return;
        if (message.role !== "user" || !fromOwner(message)) return;
        run.heard.add(message.id);
        run.since = yield* Clock.currentTimeMillis;
        run.shown = undefined;
      } else if (event.type === "turn-item.updated") {
        const run = watched.get(event.threadId);
        const item = event.payload;
        if (!run || item.runId !== run.runId) return;
        // The owner's Stop ends the sign at once; the run can take long to wind down.
        if (item.type === "run_interrupt_request" && item.message === USER_STOP_REASON)
          watched.delete(event.threadId);
        else yield* see(run, item);
      }
    },
    Effect.ignore({ log: true }),
  );

  const sign = Effect.fnUntraced(function* (threadId: ThreadId) {
    const run = watched.get(threadId);
    if (!run || run.waits.size > 0) return undefined;
    const now = yield* Clock.currentTimeMillis;
    if (now - run.since < SIGN_MS) return undefined;
    if (run.shown && now - run.shown.at < SIGN_MS) return run.shown.text;
    const step: Step = [...run.steps.values()].at(-1) ?? { kind: "thinking" };
    const text = PHRASES[step.kind][run.language].replace("{name}", () => step.name ?? "");
    run.shown = { text, at: now };
    return text;
  });

  yield* threads.streamDomainEvents.pipe(
    Stream.runForEach(observe),
    Effect.ignore({ log: true }),
    Effect.forkScoped,
  );

  return BotSigns.of({
    observe,
    sign,
    describe: (list) =>
      Effect.forEach(list, (bot) =>
        sign(bot.threadId).pipe(
          Effect.map((doing) => (doing === undefined ? bot : { ...bot, doing })),
        ),
      ),
  });
});

export const layer = Layer.effect(BotSigns, make);
