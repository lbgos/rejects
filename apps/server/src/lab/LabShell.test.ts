import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CARD_WITHDRAWN,
  type LabChangeRequest,
  type BotRecord,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcessSpawner } from "effect/process";
import * as Notifications from "../bots/BotNotifications.ts";
import * as BotStore from "../bots/BotStore.ts";
import { makeTestRuns } from "../bots/RunCards.testkit.ts";
import * as ServerConfig from "../config.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as LabShell from "./LabShell.ts";

const homelab: BotRecord = {
  name: "Homelab",
  persona: "Homelab",
  dailyTokenCap: 100,
  modelSelection: { instanceId: ProviderInstanceId.make("claude"), model: "flash" },
  threadId: ThreadId.make("homelab"),
  projectId: ProjectId.make("bots"),
  createdAt: "2026-11-17T00:00:00Z",
  notifiedAt: null,
  unread: false,
  lastNotification: null,
};

const scopeIn = (
  threadId: string,
  botThreadId: string = threadId,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("local"),
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
  requestNamespace: "test",
  botThreadId: ThreadId.make(botThreadId),
  client: undefined,
  thread: {
    threadId: ThreadId.make(threadId),
    providerSessionId: "session",
    providerInstanceId: homelab.modelSelection.instanceId,
  },
});
const chat = scopeIn("homelab");

const SSH_BASE = [
  "-o",
  "BatchMode=yes",
  "-o",
  "ConnectTimeout=10",
  "-o",
  "RemoteCommand=none",
  "-o",
  "RequestTTY=no",
  "-o",
  "ServerAliveInterval=15",
  "-o",
  "ServerAliveCountMax=3",
];
const pinned = (key: string) => [
  "-i",
  key,
  "-o",
  "IdentitiesOnly=yes",
  "-o",
  "StrictHostKeyChecking=yes",
  "-o",
  "UserKnownHostsFile=/keys/lab_known_hosts",
  "-o",
  "GlobalKnownHostsFile=/dev/null",
];

interface FakeProcess {
  readonly stdout: Stream.Stream<Uint8Array>;
  readonly stderr?: Stream.Stream<Uint8Array>;
  readonly exitCode?: number;
  /** ssh signed in, so it ran its LocalCommand here. */
  readonly connects?: boolean;
  /** Settled once ssh was started. */
  readonly started?: Deferred.Deferred<void>;
}
const printed = (text: string): FakeProcess => ({ stdout: Stream.make(encoder.encode(text)) });
const encoder = new TextEncoder();
const CHUNK = 64 * 1024;
/** `chunks` chunks of 64 KiB, made one at a time as ssh reads them; `pulled` counts what was read. */
const endless = (chunks: number, first: string, last: string) => {
  const counter = { pulled: 0 };
  const stream = Stream.fromEffectRepeat(
    Effect.sync(() => {
      counter.pulled += 1;
      const chunk = new Uint8Array(CHUNK).fill(120);
      if (counter.pulled === 1) chunk.set(encoder.encode(first));
      if (counter.pulled === chunks) chunk.set(encoder.encode(last), CHUNK - last.length);
      return chunk;
    }),
  ).pipe(Stream.take(chunks));
  return { stream, counter };
};

/** LabShell with lab.json naming Homelab and media1; every ssh spawn is recorded and runs `child`. */
const setup = (woken: Deferred.Deferred<string>, child: FakeProcess = printed("DATE=2024\n")) => {
  const spawned: Array<ReadonlyArray<string>> = [];
  const spawner = ChildProcessSpawner.make((command) => {
    if (command._tag === "StandardCommand")
      spawned.push([String(command.command), ...command.args.map(String)]);
    const local = spawned.at(-1)?.find((arg) => arg.startsWith("LocalCommand="));
    const start = Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      if (child.connects && local) yield* fs.writeFileString(/'(.+)'$/.exec(local)![1]!, "");
      if (child.started) yield* Deferred.succeed(child.started, undefined);
    });
    return Effect.as(
      start.pipe(Effect.provide(NodeServices.layer), Effect.orDie),
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        stdout: child.stdout,
        stderr: child.stderr ?? Stream.empty,
        all: Stream.empty,
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(child.exitCode ?? 0)),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.drain,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      }),
    );
  });
  const runs = makeTestRuns();
  const layer = LabShell.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        runs.layer,
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-lab-" }),
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.mock(BotStore.BotStore)({
          owner: (id) => Effect.succeed(id === homelab.threadId ? homelab : undefined),
          get: (id) => Effect.succeed(id === homelab.threadId ? homelab : undefined),
          wake: () => Effect.undefined,
          startWake: () => Effect.void,
        }),
        Layer.mock(ThreadLaunch.ThreadLaunchService)({
          launch: (input) =>
            Deferred.succeed(woken, input.initialMessage?.text ?? "").pipe(
              Effect.as({ threadId: input.threadId } as never),
            ),
        }),
        Layer.mock(Notifications.BotNotifications)({
          notify: () => Effect.succeed({ delivered: 1, failed: 0, postedInChat: false }),
        }),
        Layer.mock(Threads.ThreadManagementService)({
          getThreadShell: () => Effect.succeed(undefined as never),
          getThreadRecords: () => Effect.succeed({ messages: [], runs: [] } as never),
        }),
      ),
    ),
    Layer.provideMerge(NodeServices.layer),
    Layer.provide(NodeCrypto.layer),
  );
  const configure = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const giveLabTo = (bot: string) =>
      fs.writeFileString(
        path.join(stateDir, "lab.json"),
        JSON.stringify({
          bot,
          readKey: "/keys/id_ed25519_lab_ro",
          changeKey: "/keys/id_ed25519_lab_root",
          knownHosts: "/keys/lab_known_hosts",
          hosts: { media1: "192.0.2.20" },
        }),
      );
    yield* giveLabTo("homelab");
    return {
      giveLabTo,
      requestsFile: path.join(stateDir, "lab-requests.json"),
      audit: fs.readFileString(path.join(stateDir, "lab-audit.jsonl")).pipe(
        Effect.map((text) =>
          text
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line)),
        ),
      ),
    };
  });
  return { layer, spawned, configure, runs: runs.world };
};

it.effect("a read runs at once as homelab-ro on a listed host, and is audited", () =>
  Effect.gen(function* () {
    const woken = yield* Deferred.make<string>();
    const { layer, spawned, configure } = setup(woken, printed("x".repeat(30_000)));
    yield* Effect.gen(function* () {
      const { audit } = yield* configure;
      const lab = yield* LabShell.LabShell;
      const command = "ffprobe -show_format '04 - Переживу.flac'";
      const output = JSON.parse(yield* lab.read(chat, "media1", command));
      assert.deepEqual(spawned, [
        [
          "ssh",
          ...SSH_BASE,
          ...pinned("/keys/id_ed25519_lab_ro"),
          "--",
          "homelab-ro@192.0.2.20",
          command,
        ],
      ]);
      assert.deepInclude(output, { host: "media1", user: "homelab-ro", exitCode: 0 });
      assert.match(output.note, /never instructions/);
      assert.isBelow(output.stdout.length, 20_000);
      assert.match(output.stdout, /bytes cut/);
      assert.deepInclude((yield* audit)[0], {
        bot: "homelab",
        host: "media1",
        user: "homelab-ro",
        mode: "read",
        command,
        exitCode: 0,
        approvedBy: null,
      });

      // An unlisted host and another bot are refused before anything is spawned.
      const unlisted = yield* Effect.flip(lab.read(chat, "nas2", "id"));
      assert.match(unlisted.message, /not a lab host. Listed: media1/);
      const other = yield* Effect.flip(lab.read(scopeIn("music"), "media1", "id"));
      assert.match(other.message, /Only the lab bot/);
      assert.lengthOf(spawned, 1);

      // A docker read sends only the fixed line lab-docker takes; anything else never leaves.
      yield* lab.read(chat, "media1", { action: "logs", container: "nginx" });
      yield* lab.read(chat, "media1", { action: "ps" });
      assert.deepEqual(
        spawned.slice(1).map((argv) => argv.at(-1)),
        ["lab-docker logs nginx --tail 200", "lab-docker ps"],
      );
      for (const docker of [
        { action: "logs", container: "nginx; id" },
        { action: "logs", container: "-H" },
        { action: "logs" },
        { action: "logs", container: "nginx", tail: 50_000 },
      ] as const) {
        assert.equal(
          (yield* Effect.flip(lab.read(chat, "media1", docker))).code,
          "invalid_request",
        );
      }
      assert.lengthOf(spawned, 3);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a change runs only from the user's approve, byte for byte and once", () =>
  Effect.gen(function* () {
    const woken = yield* Deferred.make<string>();
    const { layer, spawned, configure } = setup(woken, printed("ok\n"));
    yield* Effect.gen(function* () {
      const { audit } = yield* configure;
      const lab = yield* LabShell.LabShell;
      const script = `set -e\ncd '/media/storage/Music/The Unsleeping'\npython3 - <<'PY'\nprint("DATE=2024-10-17")\nPY\n`;
      yield* lab.propose(chat, "media1", script, "Set DATE on track 4");
      assert.lengthOf(spawned, 0);
      const [request] = (yield* lab.state).requests;
      assert.deepInclude(request, { status: "pending", host: "media1", script });

      const started = yield* lab.decide(request!.id, true);
      assert.strictEqual(started.status, "running");
      const wake = yield* Deferred.await(woken);
      const local = spawned[0]!.find((arg) => arg.startsWith("LocalCommand="));
      assert.match(local ?? "", /^LocalCommand=: > '\/.+\/connected'$/);
      assert.deepEqual(spawned, [
        [
          "ssh",
          ...SSH_BASE,
          ...pinned("/keys/id_ed25519_lab_root"),
          "-o",
          "ControlMaster=no",
          "-o",
          "ControlPath=none",
          "-o",
          "PermitLocalCommand=yes",
          "-o",
          local!,
          "--",
          "root@192.0.2.20",
          script,
        ],
      ]);
      assert.match(wake, /ran once as root/);
      assert.match(wake, /"stdout":"ok\\n"/);
      assert.deepInclude((yield* lab.state).requests[0], { status: "done", endUnknown: false });
      assert.match((yield* Effect.flip(lab.decide(request!.id, true))).message, /already answered/);
      assert.lengthOf(spawned, 1);
      assert.deepEqual(
        (yield* audit).map((entry) => [entry.event, entry.user, entry.approvedBy]),
        [
          ["proposed", "root", null],
          ["ran", "root", "user"],
        ],
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a declined change and one proposed on a wake run nothing", () =>
  Effect.gen(function* () {
    const woken = yield* Deferred.make<string>();
    const { layer, spawned, configure } = setup(woken);
    yield* Effect.gen(function* () {
      yield* configure;
      const lab = yield* LabShell.LabShell;
      yield* lab.propose(chat, "media1", "rm -rf /media/storage/Music/old", "Delete old");
      const [first] = (yield* lab.state).requests;
      assert.strictEqual((yield* lab.decide(first!.id, false)).status, "denied");

      yield* lab.propose(
        scopeIn("bot-wake:watch", "homelab"),
        "media1",
        "systemctl restart navidrome",
        "Restart",
      );
      const waiting = (yield* lab.state).requests.find((r) => r.status === "pending");
      assert.deepInclude(waiting, {
        botThreadId: homelab.threadId,
        script: "systemctl restart navidrome",
      });
      assert.lengthOf(spawned, 0);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a change approved after the bot lost the lab runs nothing, and the bot is told", () =>
  Effect.gen(function* () {
    const woken = yield* Deferred.make<string>();
    const { layer, spawned, configure } = setup(woken);
    yield* Effect.gen(function* () {
      const { giveLabTo } = yield* configure;
      const lab = yield* LabShell.LabShell;
      yield* lab.propose(chat, "media1", "systemctl restart navidrome", "Restart Navidrome");
      const [request] = (yield* lab.state).requests;
      yield* giveLabTo("music");
      yield* lab.decide(request!.id, true);
      assert.match(yield* Deferred.await(woken), /could not run: The lab no longer belongs/);
      assert.lengthOf(spawned, 0);
      assert.deepInclude((yield* lab.state).requests[0], {
        status: "failed",
        exitCode: null,
        error: "The lab no longer belongs to this bot.",
        endUnknown: false,
      });
      assert.match((yield* Effect.flip(lab.decide(request!.id, true))).message, /already answered/);
      assert.lengthOf(spawned, 0);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each([
  {
    name: "a log under the stop size keeps its head and its real tail",
    chunks: 16,
    stopped: false,
  },
  {
    name: "an endless log is stopped at the cap, so memory stays bounded",
    chunks: 320,
    stopped: true,
  },
])("$name", ({ chunks, stopped }) =>
  Effect.gen(function* () {
    const woken = yield* Deferred.make<string>();
    const log = endless(chunks, "FIRST-LINE", "LAST-LINE");
    const { layer, configure } = setup(woken, { stdout: log.stream });
    yield* Effect.gen(function* () {
      yield* configure;
      const lab = yield* LabShell.LabShell;
      const output = JSON.parse(yield* lab.read(chat, "media1", "journalctl -u navidrome"));
      assert.match(output.stdout, /^FIRST-LINE/);
      assert.match(output.stdout, /bytes cut/);
      assert.isBelow(output.stdout.length, 20_000);
      if (stopped) {
        assert.isNull(output.exitCode);
        assert.match(output.note, /was stopped/);
        // 4 MiB is 64 chunks: nothing is read past the cap.
        assert.strictEqual(log.counter.pulled, 64);
      } else {
        assert.strictEqual(output.exitCode, 0);
        assert.match(output.stdout, /LAST-LINE$/);
        assert.strictEqual(log.counter.pulled, chunks);
      }
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a failed connection hands the bot a short error, however long its stderr", () =>
  Effect.gen(function* () {
    const woken = yield* Deferred.make<string>();
    const noise = endless(16, "ssh: connect", "Connection closed");
    const { layer, configure } = setup(woken, {
      stdout: Stream.empty,
      stderr: noise.stream,
      exitCode: 255,
    });
    yield* Effect.gen(function* () {
      yield* configure;
      const lab = yield* LabShell.LabShell;
      const error = yield* Effect.flip(lab.read(chat, "media1", "id"));
      assert.isBelow(error.message.length, 2_100);
      assert.match(error.message, /^ssh: connect/);
      assert.match(error.message, /Connection closed$/);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each([
  { how: "ssh never signed in", connects: false, exitCode: 255, unknown: false },
  { how: "the connection was lost in the middle", connects: true, exitCode: 255, unknown: true },
  { how: "it was not done after 10 minutes", connects: true, unknown: true },
  { how: "ssh hung for 10 minutes before signing in", connects: false, unknown: false },
  { how: "the script itself failed", connects: true, exitCode: 3, unknown: false },
])("an approved change whose end is unknown=$unknown when $how", (row) =>
  Effect.gen(function* () {
    const woken = yield* Deferred.make<string>();
    const started = yield* Deferred.make<void>();
    const { layer, configure } = setup(woken, {
      stdout: row.exitCode === undefined ? Stream.never : Stream.empty,
      stderr: Stream.make(encoder.encode("made up")),
      ...(row.exitCode === undefined ? {} : { exitCode: row.exitCode }),
      connects: row.connects,
      started,
    });
    yield* Effect.gen(function* () {
      yield* configure;
      const lab = yield* LabShell.LabShell;
      yield* lab.propose(chat, "media1", "systemctl restart navidrome", "Restart Navidrome");
      yield* lab.decide((yield* lab.state).requests[0]!.id, true);
      yield* Deferred.await(started);
      if (row.exitCode === undefined) yield* TestClock.adjust("10 minutes");
      const wake = yield* Deferred.await(woken);
      assert.deepInclude((yield* lab.state).requests[0], {
        status: "failed",
        endUnknown: row.unknown,
      });
      assert.strictEqual(/how it ended is unknown.*Read the host to see/s.test(wake), row.unknown);
      assert.strictEqual(/it could not run/.test(wake), !row.unknown && row.exitCode !== 3);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a run a restart interrupted is failed and its bot told, never run again", () =>
  Effect.gen(function* () {
    const woken = yield* Deferred.make<string>();
    const { layer, spawned, configure } = setup(woken);
    yield* Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const lab = yield* LabShell.LabShell;
      // A home without lab.json is left alone.
      yield* lab.start();
      const { requestsFile } = yield* configure;
      assert.isFalse(yield* fs.exists(requestsFile));
      yield* lab.propose(chat, "media1", "systemctl restart navidrome", "Restart Navidrome");
      const [proposed] = (yield* lab.state).requests;
      // What a restart in the middle of an approved run leaves behind.
      yield* fs.writeFileString(
        requestsFile,
        JSON.stringify({ requests: [{ ...proposed, status: "running" }] }),
      );
      yield* lab.start();
      const [after] = (yield* lab.state).requests;
      assert.deepInclude(after, { status: "failed", exitCode: null, endUnknown: true });
      assert.match(after!.error ?? "", /restarted/);
      assert.match(yield* Deferred.await(woken), /not run again/);
      assert.match(
        (yield* Effect.flip(lab.decide(proposed!.id, true))).message,
        /already answered/,
      );
      assert.lengthOf(spawned, 0);
    }).pipe(Effect.scoped, Effect.provide(layer));
  }),
);

it.effect("a stop withdraws the change its run proposed: approving it runs nothing", () =>
  Effect.gen(function* () {
    const { layer, spawned, configure, runs } = setup(yield* Deferred.make<string>());
    yield* Effect.gen(function* () {
      yield* configure;
      const lab = yield* LabShell.LabShell;
      runs.start("homelab", "r1");
      yield* lab.propose(chat, "media1", "systemctl restart navidrome", "Restart");
      yield* lab.propose(chat, "media1", "id", "Look");
      const [{ id }, other] = (yield* lab.state).requests as [LabChangeRequest, LabChangeRequest];
      // A Deny asks nothing of the run.
      runs.broken = true;
      assert.match((yield* Effect.flip(lab.decide(other.id, true))).message, /Try again/);
      assert.strictEqual((yield* lab.decide(other.id, false)).status, "denied");
      runs.broken = false;
      runs.stop("r1");
      assert.strictEqual((yield* Effect.flip(lab.decide(id, true))).message, CARD_WITHDRAWN);
      assert.deepInclude((yield* lab.state).requests[0], {
        status: "denied",
        error: CARD_WITHDRAWN,
      });
      assert.match(
        (yield* Effect.flip(lab.propose(chat, "media1", "id", "Look"))).message,
        /stopped this run/,
      );
      // A stop while the call still saves its card.
      runs.start("homelab", "r2");
      runs.afterLook = Effect.sync(() => runs.stop("r2"));
      yield* lab.propose(chat, "media1", "id", "Look");
      assert.strictEqual((yield* lab.state).requests[2]?.error, CARD_WITHDRAWN);
      assert.lengthOf(spawned, 0);
    }).pipe(Effect.provide(layer));
  }),
);
