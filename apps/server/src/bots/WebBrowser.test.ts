// @effect-diagnostics nodeBuiltinImport:off - looks for a real Chromium.
import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeChildProcess from "node:child_process";
import { chromium } from "playwright-core";
import * as Config from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as WebBrowser from "./WebBrowser.ts";

it.effect("browses as the bot's own Camoufox user with the server's key, reusing its tab", () =>
  Effect.gen(function* () {
    const key = "test-camofox-key";
    const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const steps: string[] = [];
    let shotDown = false;
    let touched = yield* Deferred.make<void>();
    let touches = 0;
    const page = "x".repeat(WebBrowser.WEB_SNAPSHOT_CHARS + 500);
    const tabs = new Map<string, string>();
    const calls: string[] = [];
    const client = HttpClient.make((request) => {
      const url = new URL(request.url);
      const body =
        request.body._tag === "Uint8Array"
          ? (JSON.parse(new TextDecoder().decode(request.body.body)) as Record<string, string>)
          : {};
      const user = url.searchParams.get("userId") ?? body.userId ?? "";
      calls.push(`${request.method} ${url.pathname} ${user} ${body.url ?? body.macro ?? ""}`);
      const reply = (json: unknown, status = 200) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(json, { status })));
      if (request.headers.authorization !== `Bearer ${key}`) return reply({ error: "key" }, 401);
      if (request.method === "GET" && url.pathname === "/tabs")
        return reply({
          tabs: tabs.has(user) ? [{ tabId: tabs.get(user), listItemId: "bot" }] : [],
        });
      if (url.pathname === "/tabs") {
        tabs.set(user, `tab-${tabs.size + 1}`);
        return reply({ tabId: tabs.get(user) });
      }
      if (url.pathname.endsWith("/navigate"))
        return reply(body.macro ? { ok: false, googleBlocked: true } : { ok: true });
      if (url.pathname.endsWith("/snapshot"))
        return reply({ url: "https://page.test/", snapshot: page });
      if (body.expression?.includes("t3-mask")) {
        const unmask = body.expression.includes("covered");
        steps.push(unmask ? "unmask" : "mask");
        const text = "Order form";
        return reply({ ok: true, result: unmask ? { covered: true, text } : text });
      }
      if (body.expression === "1") {
        touches++;
        return Deferred.succeed(touched, undefined).pipe(
          Effect.andThen(reply({ ok: true, result: 1 })),
        );
      }
      if (url.pathname.endsWith("/screenshot")) {
        steps.push("screenshot");
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            shotDown ? Response.json({ error: "x" }, { status: 500 }) : new Response(PNG),
          ),
        );
      }
      if (url.pathname.endsWith("/click"))
        return body.ref === "e9"
          ? reply({ error: "Unknown ref: e9" }, 400)
          : body.ref === "e30"
            ? reply({ error: "Internal server error" }, 422)
            : body.ref === "e31"
              ? reply({ error: "Tab was destroyed. Open a new tab." }, 410)
              : reply({ error: "Internal server error", ref: body.ref }, 500);
      return reply({ ok: true });
    });
    const layer = WebBrowser.layer.pipe(
      Layer.provideMerge(Config.layerTest(process.cwd(), { prefix: "web-browser-test-" })),
      Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
      Layer.provideMerge(SqlitePersistence.layerMemory),
      Layer.provideMerge(NodeServices.layer),
    );
    yield* Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir } = yield* Config.ServerConfig;
      yield* fs.writeFileString(
        path.join(stateDir, "camofox.json"),
        JSON.stringify({ url: "http://camofox.test", accessKey: key }),
      );
      const web = yield* WebBrowser.WebBrowser;
      const research = ThreadId.make("research");

      const results = yield* web.search(research, "linux kernel");
      assert.equal(results.snapshot.length, WebBrowser.WEB_SNAPSHOT_CHARS);
      assert.equal(results.nextOffset, WebBrowser.WEB_SNAPSHOT_CHARS);
      const rest = yield* web.browse(research, {
        action: "snapshot",
        offset: WebBrowser.WEB_SNAPSHOT_CHARS,
      });
      assert.equal(rest.page.snapshot.length, 500);
      assert.isUndefined(rest.page.nextOffset);
      yield* web.browse(ThreadId.make("briefing"), { action: "open", url: "https://a.test/" });

      const refused = yield* web.browse(research, { action: "click", ref: "e9" }).pipe(Effect.flip);
      assert.include(refused.message, "Unknown ref: e9");
      const stale = yield* web.browse(research, { action: "click", ref: "e470" }).pipe(Effect.flip);
      assert.include(stale.message, "e470 is gone. Take a snapshot");
      for (const ref of ["e30", "e31"]) {
        const failed = yield* web.browse(research, { action: "click", ref }).pipe(Effect.flip);
        assert.include(failed.message, "The click did not finish");
        assert.notInclude(failed.message, "Internal server error");
      }
      const invalid = yield* web
        .browse(research, { action: "open", url: "file:///etc/passwd" })
        .pipe(Effect.flip);
      assert.include(invalid.message, "http(s) url");
      const { shot } = yield* web.browse(research, { action: "screenshot" });
      assert.deepEqual(shot, { png: PNG, text: "Order form\nOrder form" });
      shotDown = true;
      yield* web.browse(research, { action: "screenshot" }).pipe(Effect.flip);
      // The fields are painted over for the picture only, also when it fails.
      assert.deepEqual(steps, ["mask", "screenshot", "unmask", "mask", "screenshot", "unmask"]);

      assert.deepEqual(calls.slice(0, 5), [
        "GET /tabs t3-bot-research ",
        "POST /tabs t3-bot-research ",
        "POST /tabs/tab-1/navigate t3-bot-research @google_search",
        "POST /tabs/tab-1/navigate t3-bot-research https://html.duckduckgo.com/html/?q=linux%20kernel",
        "GET /tabs/tab-1/snapshot t3-bot-research ",
      ]);
      assert.equal(calls.filter((call) => call.startsWith("POST /tabs t3-bot-research")).length, 1);
      assert.include(calls, "POST /tabs t3-bot-briefing ");
      assert.include(calls, "POST /tabs/tab-2/navigate t3-bot-briefing https://a.test/");

      // With a bots list, only the bots it names reach the browser.
      yield* fs.writeFileString(
        path.join(stateDir, "camofox.json"),
        JSON.stringify({ url: "http://camofox.test", accessKey: key, bots: ["research"] }),
      );
      const before = calls.length;
      const briefing = ThreadId.make("briefing");
      for (const off of [
        web.search(briefing, "linux kernel"),
        web.browse(briefing, { action: "open", url: "https://a.test/" }).pipe(Effect.asVoid),
      ])
        assert.include((yield* Effect.flip(off)).message, "off for this bot");
      assert.equal(calls.length, before);
      yield* web.search(research, "linux kernel");
      assert.isAbove(calls.length, before);

      // The page the user's one-off schedule waits for is touched before Camoufox would close it.
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO scheduled_tasks ${sql.insert({
        task_id: "submit",
        title: "Submit",
        prompt: "Submit the form.",
        enabled: 1,
        by_user: 1,
        schedule_json: '{"type":"once","runAt":"1970-01-01T01:00:00.000Z"}',
        project_id: "project",
        thread_id: research,
        workspace_strategy_json: '{"type":"root"}',
        model_selection_json: "{}",
        runtime_mode: "full-access",
        interaction_mode: "default",
        created_by: "agent",
        creation_source: "mcp",
        created_at: "1970-01-01T00:00:00.000Z",
        updated_at: "1970-01-01T00:00:00.000Z",
        next_run_at: "1970-01-01T01:00:00.000Z",
        last_run_status: "never",
        run_count: 0,
      })}`;
      yield* web.browse(research, { action: "snapshot" });
      const used = calls.length;
      for (const _ of [1, 2]) {
        yield* TestClock.adjust("8 minutes");
        yield* Deferred.await(touched);
        touched = yield* Deferred.make<void>();
      }
      assert.deepEqual(calls.slice(used), [
        "GET /tabs t3-bot-research ",
        "POST /tabs/tab-1/evaluate t3-bot-research ",
        "GET /tabs t3-bot-research ",
        "POST /tabs/tab-1/evaluate t3-bot-research ",
      ]);
      yield* sql`DELETE FROM scheduled_tasks`;
      yield* TestClock.adjust("1 hour");
      yield* web.browse(research, { action: "snapshot" });
      assert.equal(touches, 2);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a check that a click brings up at the same address stops the bot", () =>
  Effect.gen(function* () {
    let clicked = false;
    const client = HttpClient.make((request) => {
      const url = new URL(request.url);
      const reply = (json: unknown) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(json)));
      if (request.method === "GET" && url.pathname === "/tabs")
        return reply({ tabs: [{ tabId: "tab-1", listItemId: "bot" }] });
      if (url.pathname.endsWith("/click")) clicked = true;
      if (url.pathname.endsWith("/snapshot"))
        return reply({
          url: "https://shop.test/cart",
          snapshot: clicked
            ? "Performing security verification\nVerify you are human by completing the action below."
            : '- button "Checkout" [e4]',
        });
      return reply({ ok: true });
    });
    const layer = WebBrowser.layer.pipe(
      Layer.provideMerge(Config.layerTest(process.cwd(), { prefix: "web-browser-test-" })),
      Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
      Layer.provideMerge(SqlitePersistence.layerMemory),
      Layer.provideMerge(NodeServices.layer),
    );
    yield* Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { stateDir } = yield* Config.ServerConfig;
      yield* fs.writeFileString(
        (yield* Path.Path).join(stateDir, "camofox.json"),
        JSON.stringify({ url: "http://camofox.test", accessKey: "key" }),
      );
      const web = yield* WebBrowser.WebBrowser;
      const clock = yield* Clock.Clock;
      const waits: number[] = [];
      const { challenge } = yield* web
        .browse(ThreadId.make("shopper"), { action: "click", ref: "e4" })
        .pipe(
          Effect.provideService(Clock.Clock, {
            ...clock,
            sleep: (duration) => Effect.sync(() => void waits.push(Duration.toMillis(duration))),
          }),
        );
      assert.equal(challenge?.vendor, "cloudflare");
      assert.lengthOf(waits, 15);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a click on a Google result opens the address the bot was shown", () =>
  Effect.gen(function* () {
    const calls: string[] = [];
    const result = (ref: string, goto: string, site: string) => [
      `- link "Result from ${site}" [${ref}]:`,
      `  - /url: https://www.google.com/goto?url=${goto}`,
      `  - cite: https://${site}`,
    ];
    const shown = [
      '- heading "KVarN - Пошук Google"',
      "- navigation:",
      '  - link "Новини" [e3]',
      ...result("e15", "CAESZQ&gsessionid=x", "github.com"),
      ...result("e16", "CAESarxiv", "arxiv.org"),
    ].join("\n");
    const later = [
      '- heading "KVarN - Пошук Google"',
      ...result("e8", "CAESZQ&gsessionid=x", "github.com"),
      ...result("e15", "CAESother", "other.test"),
    ].join("\n");
    let snapshots = 0;
    const client = HttpClient.make((request) => {
      const url = new URL(request.url);
      const body =
        request.body._tag === "Uint8Array"
          ? (JSON.parse(new TextDecoder().decode(request.body.body)) as Record<string, string>)
          : {};
      calls.push(`${request.method} ${url.pathname} ${body.url ?? body.ref ?? ""}`);
      const reply = (json: unknown) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(json)));
      if (request.method === "GET" && url.pathname === "/tabs")
        return reply({
          tabs: [
            { tabId: "tab-1", listItemId: "bot", url: "https://www.google.com/search?q=KVarN" },
          ],
        });
      if (url.pathname.endsWith("/snapshot"))
        return reply({
          url: "https://www.google.com/search?q=KVarN",
          snapshot: snapshots++ === 0 ? shown : later,
        });
      return reply({ ok: true });
    });
    const layer = WebBrowser.layer.pipe(
      Layer.provideMerge(Config.layerTest(process.cwd(), { prefix: "web-browser-test-" })),
      Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
      Layer.provideMerge(SqlitePersistence.layerMemory),
      Layer.provideMerge(NodeServices.layer),
    );
    yield* Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { stateDir } = yield* Config.ServerConfig;
      yield* fs.writeFileString(
        (yield* Path.Path).join(stateDir, "camofox.json"),
        JSON.stringify({ url: "http://camofox.test", accessKey: "key" }),
      );
      const web = yield* WebBrowser.WebBrowser;
      const deep = ThreadId.make("deep");
      const unseen = yield* web.browse(deep, { action: "click", ref: "e15" }).pipe(Effect.flip);
      assert.include(unseen.message, "e15 is gone. Take a snapshot");
      assert.notInclude(calls, "POST /tabs/tab-1/click e15");

      yield* web.browse(deep, { action: "snapshot" });
      yield* web.browse(deep, { action: "click", ref: "e15" });
      assert.include(
        calls,
        "POST /tabs/tab-1/navigate https://www.google.com/goto?url=CAESZQ&gsessionid=x",
      );
      assert.notInclude(calls, "POST /tabs/tab-1/click e15");
      yield* web.browse(deep, { action: "click", ref: "e8" });
      assert.lengthOf(
        calls.filter(
          (call) =>
            call ===
            "POST /tabs/tab-1/navigate https://www.google.com/goto?url=CAESZQ&gsessionid=x",
        ),
        2,
      );
      yield* web.browse(deep, { action: "click", ref: "e3" });
      assert.include(calls, "POST /tabs/tab-1/click e3");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("names a host that does not exist instead of the browser's internal error", () =>
  Effect.gen(function* () {
    const lookup = (code: string | undefined) => (host: string) =>
      code === undefined
        ? Promise.resolve({ host })
        : Promise.reject(Object.assign(new Error(code), { code }));
    assert.equal(
      yield* WebBrowser.missingHost("https://darstar.ua/ua/search?q=3090", lookup("ENOTFOUND")),
      "darstar.ua",
    );
    assert.equal(
      yield* WebBrowser.missingHost("https://www.olx.ua(d)/uk/obyavlenie/x", lookup("ENOTFOUND")),
      "www.olx.ua(d)",
    );
    assert.isUndefined(yield* WebBrowser.missingHost("https://a.test/", lookup("EAI_AGAIN")));
    assert.isUndefined(yield* WebBrowser.missingHost("https://a.test/", lookup(undefined)));
  }),
);

const WALL =
  "Performing security verification\nVerify you are human by completing the action below.";

const openBehindWall = (trawlUrl: string | undefined, scrape: () => Response) =>
  Effect.gen(function* () {
    const scraped: unknown[] = [];
    const client = HttpClient.make((request) => {
      const url = new URL(request.url);
      const reply = (response: Response) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, response));
      if (url.hostname === "trawl.test") {
        scraped.push(
          request.body._tag === "Uint8Array"
            ? JSON.parse(new TextDecoder().decode(request.body.body))
            : undefined,
        );
        return reply(scrape());
      }
      if (request.method === "GET" && url.pathname === "/tabs")
        return reply(Response.json({ tabs: [{ tabId: "tab-1", listItemId: "bot" }] }));
      if (url.pathname.endsWith("/snapshot"))
        return reply(Response.json({ url: "https://shop.test/wall", snapshot: WALL }));
      return reply(Response.json({ ok: true }));
    });
    const layer = WebBrowser.layer.pipe(
      Layer.provideMerge(Config.layerTest(process.cwd(), { prefix: "web-browser-test-" })),
      Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
      Layer.provideMerge(SqlitePersistence.layerMemory),
      Layer.provideMerge(NodeServices.layer),
    );
    return yield* Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { stateDir } = yield* Config.ServerConfig;
      yield* fs.writeFileString(
        (yield* Path.Path).join(stateDir, "camofox.json"),
        JSON.stringify({ url: "http://camofox.test", accessKey: "key", trawlUrl }),
      );
      const clock = yield* Clock.Clock;
      const result = yield* (yield* WebBrowser.WebBrowser)
        .browse(ThreadId.make("shopper"), { action: "open", url: "https://shop.test/item" })
        .pipe(Effect.provideService(Clock.Clock, { ...clock, sleep: () => Effect.void }));
      return { ...result, scraped };
    }).pipe(Effect.provide(layer));
  });

it.effect("an open that stays on a check is read through trawl and says so", () =>
  Effect.gen(function* () {
    const { page, challenge, scraped } = yield* openBehindWall("http://trawl.test:8191", () =>
      Response.json({
        url: "https://shop.test/item",
        statusCode: 200,
        html: "<html><head><title>Item &amp; Co</title><style>p{}</style></head><body><script>x()</script><h1>Widget</h1><p>Price: 5&nbsp;USD</p><p>In stock</p></body></html>",
      }),
    );
    assert.isUndefined(challenge);
    assert.deepEqual(scraped, [{ url: "https://shop.test/item", solveEmbeddedCaptchas: true }]);
    assert.equal(page.url, "https://shop.test/item");
    assert.equal(page.snapshot, "Item & Co\n\nWidget\nPrice: 5 USD\nIn stock");
    assert.include(page.note, "solver");

    // Unclosed markup in a script and after the page made each pass rescan to the end.
    const hostile = yield* openBehindWall("http://trawl.test:8191", () =>
      Response.json({
        url: "https://shop.test/item",
        statusCode: 200,
        html: `<html><head><title>Item</title></head><body><script>${'<!--<title<div class="<svg'.repeat(60_000)}</script><h1>Widget</h1></body></html>${"<".repeat(60_000)}`,
      }),
    );
    assert.isUndefined(hostile.challenge);
    assert.isTrue(hostile.page.snapshot.startsWith("Item\n\nWidget\n<<<"));
  }),
);

it.effect("a check stays a check when trawl is off, fails, or meets it too", () =>
  Effect.gen(function* () {
    const off = yield* openBehindWall(undefined, () => Response.json({}));
    assert.equal(off.challenge?.vendor, "cloudflare");
    assert.lengthOf(off.scraped, 0);

    const down = yield* openBehindWall("http://trawl.test:8191", () =>
      Response.json({ error: "boom" }, { status: 500 }),
    );
    assert.equal(down.challenge?.vendor, "cloudflare");

    const malformed = yield* openBehindWall("example.test:9378", () => Response.json({}));
    assert.equal(malformed.challenge?.vendor, "cloudflare");
    assert.lengthOf(malformed.scraped, 0);

    const walled = yield* openBehindWall("http://trawl.test:8191", () =>
      Response.json({
        url: "https://shop.test/item",
        statusCode: 200,
        html: `<html><head><title>Just a moment...</title></head><body>${WALL}</body></html>`,
      }),
    );
    assert.equal(walled.challenge?.vendor, "cloudflare");
    assert.isUndefined(walled.page.note);
  }),
);

const openWithCheckbox = (
  wall: boolean,
  solvesAfter: number | undefined,
  renderAfter = 0,
  awsWaf = false,
) =>
  Effect.gen(function* () {
    const clicks: Array<{ readonly x: number; readonly y: number }> = [];
    let probes = 0;
    const solved = () => solvesAfter !== undefined && clicks.length >= solvesAfter;
    const client = HttpClient.make((request) => {
      const url = new URL(request.url);
      const body =
        request.body._tag === "Uint8Array"
          ? (JSON.parse(new TextDecoder().decode(request.body.body)) as {
              coordinates?: { x: number; y: number };
            })
          : {};
      const reply = (json: unknown) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(json)));
      if (request.method === "GET" && url.pathname === "/tabs")
        return reply({ tabs: [{ tabId: "tab-1", listItemId: "bot" }] });
      if (url.pathname.endsWith("/click") && body.coordinates) clicks.push(body.coordinates);
      if (url.pathname.endsWith("/evaluate")) {
        const rendered = ++probes > renderAfter;
        return reply({
          ok: true,
          result: {
            title: awsWaf ? "" : wall && !solved() ? "Трохи зачекайте…" : "Item",
            boxes: awsWaf || !rendered || solved() ? [] : [{ x: 200, y: 113, height: 65 }],
            loading: !rendered,
            awsWaf,
          },
        });
      }
      if (url.pathname.endsWith("/snapshot"))
        return reply({
          url: "https://shop.test/item",
          snapshot:
            awsWaf || (wall && !solved()) ? "- main" : '- heading "Item"\n- button "Buy" [e1]',
        });
      return reply({ ok: true });
    });
    const layer = WebBrowser.layer.pipe(
      Layer.provideMerge(Config.layerTest(process.cwd(), { prefix: "web-browser-test-" })),
      Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
      Layer.provideMerge(SqlitePersistence.layerMemory),
      Layer.provideMerge(NodeServices.layer),
    );
    return yield* Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { stateDir } = yield* Config.ServerConfig;
      yield* fs.writeFileString(
        (yield* Path.Path).join(stateDir, "camofox.json"),
        JSON.stringify({ url: "http://camofox.test", accessKey: "key" }),
      );
      const clock = yield* Clock.Clock;
      const result = yield* (yield* WebBrowser.WebBrowser)
        .browse(ThreadId.make("shopper"), { action: "open", url: "https://shop.test/item" })
        .pipe(Effect.provideService(Clock.Clock, { ...clock, sleep: () => Effect.void }));
      return { ...result, clicks };
    }).pipe(Effect.provide(layer));
  });

it.effect("clicks a Turnstile checkbox like a person, at most twice", () =>
  Effect.gen(function* () {
    const check = yield* openWithCheckbox(true, 1);
    assert.isUndefined(check.challenge);
    assert.equal(check.page.snapshot, '- heading "Item"\n- button "Buy" [e1]');
    assert.lengthOf(check.clicks, 1);
    const [click] = check.clicks;
    assert.isTrue(
      click !== undefined && click.x >= 216 && click.x <= 226 && Math.abs(click.y - 145.5) <= 4,
      JSON.stringify(click),
    );

    const stuck = yield* openWithCheckbox(true, undefined);
    assert.equal(stuck.challenge?.vendor, "cloudflare");
    assert.lengthOf(stuck.clicks, 2);

    const form = yield* openWithCheckbox(false, undefined);
    assert.isUndefined(form.challenge);
    assert.lengthOf(form.clicks, 2);

    // The widget renders a moment after the page; the browser waits for it.
    const late = yield* openWithCheckbox(false, 1, 2);
    assert.lengthOf(late.clicks, 1);

    const waf = yield* openWithCheckbox(false, undefined, 0, true);
    assert.equal(waf.challenge?.vendor, "aws-waf");
    assert.lengthOf(waf.clicks, 0);
  }),
);

const STORY = "https://news.test/story";
const FIRECRAWL = "http://firecrawl.test:3002";
const ARTICLE = `# Kernel 7.0 released\n\n${"The release brings new drivers. ".repeat(500)}`;
const scraped = (markdown: string, metadata: Record<string, unknown> = {}) =>
  Effect.succeed(
    Response.json({
      success: true,
      data: { markdown, metadata: { url: STORY, statusCode: 200, ...metadata } },
    }),
  );

const searched = (web: ReadonlyArray<Record<string, string>>) =>
  Effect.succeed(Response.json({ success: true, data: { web } }));

/** Firecrawl at firecrawl.test when `firecrawlUrl` is set; Camoufox serves the story with one ref. */
const withReader = (
  firecrawlUrl: string | undefined,
  scrape: (path: string) => Effect.Effect<Response>,
  {
    tabUrl,
    listing = Effect.void,
    firecrawlSearch,
  }: {
    readonly tabUrl?: string;
    readonly listing?: Effect.Effect<void>;
    readonly firecrawlSearch?: boolean;
  } = {},
) => {
  const firecrawl: Array<{
    readonly path: string;
    readonly auth: string | undefined;
    readonly body: unknown;
  }> = [];
  const camofox: string[] = [];
  const client = HttpClient.make((request) => {
    const url = new URL(request.url);
    const body: unknown =
      request.body._tag === "Uint8Array"
        ? JSON.parse(new TextDecoder().decode(request.body.body))
        : {};
    if (url.hostname === "firecrawl.test") {
      firecrawl.push({ path: url.pathname, auth: request.headers.authorization, body });
      return scrape(url.pathname).pipe(
        Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
      );
    }
    const fields = body as { readonly url?: string; readonly ref?: string };
    camofox.push(`${request.method} ${url.pathname} ${fields.url ?? fields.ref ?? ""}`);
    const reply = (json: unknown) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(json)));
    if (request.method === "GET" && url.pathname === "/tabs")
      return listing.pipe(
        Effect.andThen(reply({ tabs: [{ tabId: "tab-1", listItemId: "bot", url: tabUrl }] })),
      );
    if (url.pathname.endsWith("/snapshot"))
      return reply({ url: STORY, snapshot: '- heading "Story"\n- link "Next" [e1]' });
    return reply({ ok: true });
  });
  const layer = WebBrowser.layer.pipe(
    Layer.provideMerge(Config.layerTest(process.cwd(), { prefix: "web-browser-test-" })),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(NodeServices.layer),
  );
  const run = <A, E>(effect: Effect.Effect<A, E, WebBrowser.WebBrowser>) =>
    Effect.gen(function* () {
      const { stateDir } = yield* Config.ServerConfig;
      yield* (yield* FileSystem.FileSystem).writeFileString(
        (yield* Path.Path).join(stateDir, "camofox.json"),
        JSON.stringify({
          url: "http://camofox.test",
          accessKey: "key",
          firecrawlUrl,
          firecrawlSearch,
          firecrawlKey: "fc-key",
        }),
      );
      return yield* effect;
    }).pipe(Effect.provide(layer));
  return { firecrawl, camofox, run };
};

const openStory = (account?: string) =>
  Effect.gen(function* () {
    return yield* (yield* WebBrowser.WebBrowser).browse(ThreadId.make("reader"), {
      action: "open",
      url: STORY,
      ...(account === undefined ? {} : { account }),
    });
  });

it.effect(
  "an open reads a public page through Firecrawl; snapshot then opens it in the tab; a standalone search runs there too",
  () =>
    Effect.gen(function* () {
      const reader = withReader(FIRECRAWL, (path) =>
        path === "/v2/search"
          ? searched([
              { url: STORY, title: " Kernel 7.0 released ", description: "New drivers." },
              { url: "file:///etc/passwd", title: "Local" },
              { url: "https://lwn.net/" },
            ])
          : scraped(ARTICLE, { title: ["Kernel 7.0"] }),
      );
      yield* reader.run(
        Effect.gen(function* () {
          const web = yield* WebBrowser.WebBrowser;
          const bot = ThreadId.make("reader");
          const text = `Kernel 7.0\n\n${ARTICLE.trim()}`;
          const opened = yield* openStory();
          assert.deepEqual(reader.firecrawl, [
            {
              path: "/v2/scrape",
              auth: "Bearer fc-key",
              body: { url: STORY, formats: ["markdown"], onlyMainContent: true, maxAge: 0 },
            },
          ]);
          assert.equal(opened.via, "firecrawl");
          assert.deepEqual(opened.page, {
            url: STORY,
            snapshot: text.slice(0, WebBrowser.WEB_SNAPSHOT_CHARS),
            nextOffset: WebBrowser.WEB_SNAPSHOT_CHARS,
            note: WebBrowser.FIRECRAWL_NOTE,
          });
          const rest = yield* web.browse(bot, {
            action: "snapshot",
            offset: WebBrowser.WEB_SNAPSHOT_CHARS,
          });
          assert.equal(rest.page.snapshot, text.slice(WebBrowser.WEB_SNAPSHOT_CHARS));
          assert.isUndefined(rest.page.nextOffset);
          for (const refused of [
            { action: "click", ref: "e1" },
            { action: "type", ref: "e1", text: "kernel" },
          ] as const) {
            const noRefs = yield* web.browse(bot, refused).pipe(Effect.flip);
            assert.include(noRefs.message, "Call snapshot");
          }
          assert.deepEqual(reader.camofox, ["GET /tabs "]);

          const live = yield* web.browse(bot, { action: "snapshot" });
          assert.isUndefined(live.via);
          assert.include(live.page.snapshot, "[e1]");
          yield* web.browse(bot, { action: "click", ref: "e1" });
          assert.includeMembers(reader.camofox, [
            `POST /tabs/tab-1/navigate ${STORY}`,
            "POST /tabs/tab-1/click e1",
          ]);
          assert.lengthOf(reader.firecrawl, 1);

          // An account call runs in the vault's browser; the tab and its refs are current again.
          yield* openStory();
          yield* web.forget(bot);
          yield* web.browse(bot, { action: "click", ref: "e1" });
          assert.lengthOf(
            reader.camofox.filter((call) => call === "POST /tabs/tab-1/click e1"),
            2,
          );

          // A standalone bot's search reads Firecrawl's results; any other search runs in the tab.
          const found = yield* web.search(bot, "kernel 7.0", { firecrawl: true });
          assert.deepEqual(reader.firecrawl.at(-1), {
            path: "/v2/search",
            auth: "Bearer fc-key",
            body: { query: "kernel 7.0", limit: 8 },
          });
          assert.deepEqual(found, {
            url: "",
            snapshot: `1. Kernel 7.0 released\n   ${STORY}\n   New drivers.\n2. https://lwn.net/\n   https://lwn.net/`,
            note: WebBrowser.FIRECRAWL_SEARCH_NOTE,
          });
          const reads = reader.firecrawl.length;
          const inTab = yield* web.search(bot, "kernel 7.0");
          assert.include(inTab.snapshot, "[e1]");
          assert.lengthOf(reader.firecrawl, reads);
        }),
      );
    }),
);

it.effect("a configured search prefers Firecrawl unless the caller needs the browser", () =>
  Effect.gen(function* () {
    const reader = withReader(
      FIRECRAWL,
      () => searched([{ url: STORY, title: "Kernel release" }]),
      { firecrawlSearch: true },
    );
    yield* reader.run(
      Effect.gen(function* () {
        const web = yield* WebBrowser.WebBrowser;
        const bot = ThreadId.make("reader");
        const found = yield* web.search(bot, "kernel");
        assert.include(found.snapshot, "1. Kernel release");
        assert.deepEqual(
          reader.firecrawl.map((request) => request.path),
          ["/v2/search"],
        );
        assert.deepEqual(reader.camofox, []);

        const inTab = yield* web.search(bot, "kernel", { firecrawl: false });
        assert.include(inTab.snapshot, "[e1]");
        assert.lengthOf(reader.firecrawl, 1);
      }),
    );
  }),
);

it.effect(
  "an open goes to Camoufox when Firecrawl fails, is unset, or the call has an account",
  () =>
    Effect.gen(function* () {
      const fallsBack = (
        firecrawlUrl: string | undefined,
        scrape: () => Effect.Effect<Response>,
        { account, tabUrl }: { readonly account?: string; readonly tabUrl?: string } = {},
      ) =>
        Effect.gen(function* () {
          const reader = withReader(firecrawlUrl, scrape, tabUrl === undefined ? {} : { tabUrl });
          const { page, via } = yield* reader.run(openStory(account));
          assert.isUndefined(via);
          assert.include(page.snapshot, "[e1]");
          assert.include(reader.camofox, `POST /tabs/tab-1/navigate ${STORY}`);
          return reader.firecrawl.length;
        });
      const wall = `${WALL}\n${"This page checks your browser. ".repeat(5)}`;
      for (const scrape of [
        () => scraped(wall),
        () => scraped(ARTICLE, { title: "Just a moment..." }),
        () => scraped("Loading"),
        () => scraped("You need to enable JavaScript to run this app. ".repeat(3)),
        () => scraped(ARTICLE, { statusCode: 404 }),
        () => Effect.succeed(Response.json({ success: false, error: "boom" })),
        () => Effect.succeed(Response.json({ error: "boom" }, { status: 500 })),
        () => scraped(ARTICLE, { url: "file:///etc/passwd" }),
      ])
        assert.equal(yield* fallsBack(FIRECRAWL, scrape), 1);

      assert.equal(yield* fallsBack(undefined, () => scraped(ARTICLE)), 0);
      for (const malformed of ["//firecrawl.test:3002", "firecrawl.test:3002"])
        assert.equal(yield* fallsBack(malformed, () => scraped(ARTICLE)), 0);

      const searchFallsBack = (
        firecrawlUrl: string | undefined,
        search: () => Effect.Effect<Response>,
      ) =>
        Effect.gen(function* () {
          const reader = withReader(firecrawlUrl, search);
          const found = yield* reader.run(
            Effect.gen(function* () {
              return yield* (yield* WebBrowser.WebBrowser).search(
                ThreadId.make("reader"),
                "kernel",
                { firecrawl: true },
              );
            }),
          );
          assert.include(found.snapshot, "[e1]");
          return reader.firecrawl.length;
        });
      for (const search of [
        () => searched([]),
        () => searched([{ url: "javascript:alert(1)", title: "Script" }]),
        () => Effect.succeed(Response.json({ success: false, error: "boom" })),
        () => Effect.succeed(Response.json({ error: "boom" }, { status: 500 })),
      ])
        assert.equal(yield* searchFallsBack(FIRECRAWL, search), 1);
      for (const off of [undefined, "example.test:3002"])
        assert.equal(yield* searchFallsBack(off, () => searched([{ url: STORY }])), 0);
      assert.equal(yield* fallsBack(FIRECRAWL, () => scraped(ARTICLE), { account: "olx.ua" }), 0);
      for (const tabUrl of ["https://www.news.test/", "https://m.news.test/cart"])
        assert.equal(yield* fallsBack(FIRECRAWL, () => scraped(ARTICLE), { tabUrl }), 0);

      // A timeout pauses Firecrawl for a minute, so a dead service does not cost every open 30 s.
      const arrived = yield* Deferred.make<void>();
      let scrapes = 0;
      const slow = withReader(FIRECRAWL, () =>
        scrapes++ === 0
          ? Deferred.succeed(arrived, undefined).pipe(Effect.andThen(Effect.never))
          : scraped(ARTICLE),
      );
      const [late, paused, resumed] = yield* slow.run(
        Effect.gen(function* () {
          const open = yield* openStory().pipe(Effect.forkChild);
          yield* Deferred.await(arrived);
          yield* TestClock.adjust("30 seconds");
          const late = yield* Fiber.join(open);
          const paused = yield* openStory();
          yield* TestClock.adjust("60 seconds");
          return [late, paused, yield* openStory()] as const;
        }),
      );
      assert.isUndefined(late.via);
      assert.isUndefined(paused.via);
      assert.equal(resumed.via, "firecrawl");
      assert.equal(scrapes, 2);

      // A hung tab listing costs the read 5 s, not Camoufox's 90 s and the read itself.
      const listed = yield* Deferred.make<void>();
      const hung = withReader(FIRECRAWL, () => scraped(ARTICLE), {
        listing: Deferred.succeed(listed, undefined).pipe(Effect.andThen(Effect.never)),
      });
      const read = yield* hung.run(
        Effect.gen(function* () {
          const open = yield* openStory().pipe(Effect.forkChild);
          yield* Deferred.await(listed);
          yield* TestClock.adjust("5 seconds");
          return yield* Fiber.join(open);
        }),
      );
      assert.equal(read.via, "firecrawl");
    }),
);

const chromiumPath = NodeChildProcess.spawnSync("which", ["chromium"]).stdout?.toString().trim();

it.live.skipIf(!chromiumPath)(
  "a picture hides secret fields the page keeps drawing again, in frames and shadow roots too",
  () =>
    Effect.gen(function* () {
      const browser = yield* Effect.acquireRelease(
        Effect.promise(() => chromium.launch({ executablePath: chromiumPath! })),
        (open) => Effect.promise(() => open.close()),
      );
      const page = yield* Effect.promise(() => browser.newPage());
      const client = HttpClient.make((request) => {
        const { pathname } = new URL(request.url);
        const body =
          request.body._tag === "Uint8Array"
            ? (JSON.parse(new TextDecoder().decode(request.body.body)) as { expression?: string })
            : {};
        const answer = async () => {
          if (pathname.endsWith("/evaluate"))
            return Response.json({ ok: true, result: await page.evaluate(body.expression!) });
          if (pathname.endsWith("/screenshot")) {
            await page.evaluate("drawnAgain()");
            return new Response(new Uint8Array(await page.screenshot()));
          }
          return Response.json(
            pathname.endsWith("/snapshot")
              ? { url: "https://form.test/", snapshot: "Order" }
              : { tabs: [{ tabId: "tab-1", listItemId: "bot" }] },
          );
        };
        return Effect.promise(answer).pipe(
          Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
        );
      });
      const layer = WebBrowser.layer.pipe(
        Layer.provideMerge(Config.layerTest(process.cwd(), { prefix: "web-browser-mask-" })),
        Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
        Layer.provideMerge(SqlitePersistence.layerMemory),
        Layer.provideMerge(NodeServices.layer),
      );
      yield* Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { stateDir } = yield* Config.ServerConfig;
        yield* fs.writeFileString(
          path.join(stateDir, "camofox.json"),
          JSON.stringify({ url: "http://camofox.test", accessKey: "test-camofox-key" }),
        );
        const web = yield* WebBrowser.WebBrowser;
        // Every place draws its fields anew on a timer. With `renew` the shadow host is new each time.
        const shoot = Effect.fn("shoot")(function* (secret: string, renew = false) {
          const fields = (place: string) =>
            `<input type=password value=${secret}><input autocomplete=one-time-code style="color:red" value=${place}-${secret}>`;
          yield* Effect.promise(() =>
            page.goto(
              `data:text/html,${encodeURIComponent(`<style>#main input { color: green !important; transition: color 1s }</style>
              <p>Order</p><div id=main></div><div id=host></div><iframe srcdoc="<div id=main></div>"></iframe>
              <script>
                let draws = 0;
                const shadow = () => document.querySelector("#host").shadowRoot;
                document.querySelector("#host").attachShadow({ mode: "open" });
                const draw = () => {
                  if (${renew}) {
                    const host = document.createElement("div");
                    host.id = "host";
                    host.attachShadow({ mode: "open" });
                    document.querySelector("#host").replaceWith(host);
                  }
                  document.querySelector("#main").innerHTML = ${JSON.stringify(fields("page"))};
                  shadow().innerHTML = ${JSON.stringify(fields("shadow"))};
                  const inner = document.querySelector("iframe").contentDocument.querySelector("#main");
                  if (inner) inner.innerHTML = ${JSON.stringify(fields("frame"))};
                  draws++;
                };
                const drawnAgain = () => new Promise((resolve) => {
                  const from = draws;
                  const id = setInterval(() => draws > from + 1 && (clearInterval(id), resolve()), 5);
                });
                setInterval(draw, 20);
              </script>`)}`,
            ),
          );
          yield* Effect.promise(() => page.evaluate("drawnAgain()"));
          return yield* web.browse(ThreadId.make("research"), { action: "screenshot" });
        });
        const one = (yield* shoot("hunter2222")).shot!;
        const two = (yield* shoot("swordfish9")).shot!;
        assert.isAbove(one.png.length, 1000);
        assert.isTrue(Buffer.from(one.png).equals(two.png));
        for (const place of ["page", "shadow", "frame"])
          assert.include(two.text, `${place}-swordfish9`);
        // Nothing stays painted, and a field in a root the mask never saw stops the picture.
        const painted = "document.adoptedStyleSheets.length + shadow().adoptedStyleSheets.length";
        assert.equal(yield* Effect.promise(() => page.evaluate(painted)), 0);
        const refused = yield* shoot("hunter2222", true).pipe(Effect.flip);
        assert.include(refused.message, "was not sent");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
);
