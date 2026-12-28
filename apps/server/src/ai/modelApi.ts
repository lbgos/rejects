import type { AiFamily, AiJob, AiModel } from "@t3tools/contracts";
import type { ProviderCatalogModel } from "@t3tools/provider-core/server/ModelCatalog";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpClientRequest } from "effect/http";
import { type AiAddress, type HostAddresses, sendTo } from "./address.ts";
import { AiError } from "./AiError.ts";

/** A model server at an address that was checked, with the headers that carry its key. */
export interface ModelServer {
  readonly address: AiAddress;
  readonly found: HostAddresses;
  readonly headers: Readonly<Record<string, string>>;
}

const LIST_WITHIN = "5 seconds";
const MAX_PAGES = 10;
const MAX_MODELS = 500;

const ListedModel = Schema.Struct({
  id: Schema.String,
  name: Schema.optional(Schema.NullOr(Schema.String)),
  display_name: Schema.optional(Schema.NullOr(Schema.String)),
  capabilities: Schema.optional(Schema.Unknown),
  modalities: Schema.optional(Schema.Unknown),
  input_modalities: Schema.optional(Schema.Unknown),
  architecture: Schema.optional(Schema.Unknown),
});
const ModelPage = Schema.Struct({
  data: Schema.Array(ListedModel),
  has_more: Schema.optional(Schema.NullOr(Schema.Boolean)),
  last_id: Schema.optional(Schema.NullOr(Schema.String)),
});
const Efforts = Schema.Struct({ effort: Schema.Record(Schema.String, Schema.Unknown) });
const decodePage = Schema.decodeUnknownOption(ModelPage);
const decodeEfforts = Schema.decodeUnknownOption(Efforts);
type ListedModel = typeof ListedModel.Type;

const request = (server: ModelServer, make: typeof HttpClientRequest.get, path: string) =>
  make(`${server.address.base}${path}`).pipe(
    HttpClientRequest.setHeaders({ "anthropic-version": "2023-06-01", ...server.headers }),
  );

const exchange = (server: ModelServer, sent: HttpClientRequest.HttpClientRequest) =>
  sendTo(server.address, server.found, sent).pipe(
    Effect.flatMap((response) =>
      response.json.pipe(
        Effect.orElseSucceed((): unknown => undefined),
        Effect.map((body) => ({ status: response.status, body })),
      ),
    ),
  );

const inTime = <A, R>(server: ModelServer, effect: Effect.Effect<A, AiError, R>) =>
  effect.pipe(
    Effect.timeoutOrElse({
      duration: LIST_WITHIN,
      orElse: () =>
        Effect.fail(new AiError({ code: "connection_timeout", subject: server.address.host })),
    }),
  );

const readPage = Effect.fnUntraced(function* (server: ModelServer, path: string) {
  const { status, body } = yield* exchange(
    server,
    request(server, HttpClientRequest.get, path).pipe(
      HttpClientRequest.setUrlParam("limit", "1000"),
    ),
  );
  if (status === 401 || status === 403) return yield* new AiError({ code: "key_rejected" });
  if (status === 429 || status >= 500)
    return yield* new AiError({ code: "connection_timeout", subject: server.address.host });
  const page = status >= 200 && status < 300 ? decodePage(body) : Option.none();
  if (Option.isNone(page)) return yield* new AiError({ code: "wrong_api" });
  return page.value;
});

/** The server's models, and whether its paths start with `/v1` or the address already says so. */
export const listModels = Effect.fn("modelApi.listModels")(function* (server: ModelServer) {
  const first = yield* readPage(server, "/v1/models").pipe(
    Effect.map((page) => ({ page, prefix: "/v1" })),
    Effect.catchIf(
      ({ code }) => code === "wrong_api",
      () => readPage(server, "/models").pipe(Effect.map((page) => ({ page, prefix: "" }))),
    ),
    (effect) => inTime(server, effect),
  );
  const models = new Map(first.page.data.map((model) => [model.id, model]));
  let { page } = first;
  for (let count = 1; count < MAX_PAGES && page.has_more && page.last_id; count++) {
    page = yield* inTime(
      server,
      readPage(server, `${first.prefix}/models?after_id=${encodeURIComponent(page.last_id)}`),
    );
    for (const model of page.data) models.set(model.id, model);
  }
  return { prefix: first.prefix, listed: [...models.values()].slice(0, MAX_MODELS) };
});

/** Whether the server refuses the same question without the key, or `checkPath` with it. */
export const provesKey = Effect.fn("modelApi.provesKey")(function* (
  server: ModelServer,
  prefix: string,
  checkPath: string | undefined,
) {
  if (checkPath !== undefined) {
    const { status } = yield* inTime(
      server,
      exchange(server, request(server, HttpClientRequest.get, checkPath)),
    );
    if (status === 401 || status === 403) return yield* new AiError({ code: "key_rejected" });
    return status >= 200 && status < 300;
  }
  return yield* inTime(server, readPage({ ...server, headers: {} }, `${prefix}/models`)).pipe(
    Effect.as(false),
    Effect.catch(({ code }) => Effect.succeed(code === "key_rejected")),
  );
});

/** A gateway that can't reach what is behind it, or a server with too much to do: ask again later. */
const BUSY = [429, 502, 503, 504];

/** An empty request costs nothing: a server that has the route answers it with a JSON error. */
const hasRoute = Effect.fnUntraced(function* (
  server: ModelServer,
  path: string,
  isOptional = false,
) {
  const { status, body } = yield* inTime(
    server,
    exchange(
      server,
      request(server, HttpClientRequest.post, path).pipe(HttpClientRequest.bodyJsonUnsafe({})),
    ),
  );
  // A server that is only busy says so on the other routes too, and those decide.
  if (BUSY.includes(status) && isOptional) return "no";
  if (BUSY.includes(status))
    return yield* new AiError({ code: "connection_timeout", subject: server.address.host });
  if (status === 401 || status === 403) return "refused";
  return typeof body === "object" && body !== null && ![404, 405, 501].includes(status)
    ? "yes"
    : "no";
});

/** Fails when any route got no HTTP answer: that says nothing about what the server can do. */
export const offeredJobs = Effect.fn("modelApi.offeredJobs")(function* (
  server: ModelServer,
  prefix: string,
) {
  const [bots, chat, listen] = yield* Effect.all(
    [
      // Claude Code adds /v1 itself.
      hasRoute(server, "/v1/messages"),
      hasRoute(server, `${prefix}/chat/completions`),
      hasRoute(server, `${prefix}/audio/transcriptions`, true),
    ],
    { concurrency: "unbounded" },
  );
  const runs = bots === "yes" || chat === "yes";
  const jobs: ReadonlyArray<AiJob> = [
    ...(bots === "yes" ? (["bots"] as const) : []),
    ...(runs ? (["ask", "sorting"] as const) : []),
    ...(listen === "yes" ? (["listen"] as const) : []),
  ];
  return {
    offers: { jobs, chat: chat === "yes" },
    /** It lets nobody in without another key. */
    isRefused: !runs && (bots === "refused" || chat === "refused"),
  };
});

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null;
const field = (value: unknown, name: string) => (isObject(value) ? value[name] : undefined);

/** The forms servers use to say what a model takes; undefined when this one says nothing. */
const takesImages = (said: unknown): boolean | undefined => {
  if (Array.isArray(said)) return said.includes("image") || said.includes("vision");
  if (!isObject(said)) return undefined;
  if (typeof said.vision === "boolean") return said.vision;
  const image = field(said.image_input, "supported");
  return typeof image === "boolean" ? image : takesImages(said.input);
};

/** Whether the server itself says that the model reads pictures. A name proves nothing. */
export const readsPictures = Effect.fn("modelApi.readsPictures")(function* (
  server: ModelServer,
  id: string,
) {
  const { listed } = yield* listModels(server);
  const model =
    listed.find((entry) => entry.id === id) ?? listed.find((entry) => isModel(entry.id, id));
  if (model === undefined) return false;
  for (const said of [
    model.input_modalities,
    field(model.architecture, "input_modalities"),
    model.modalities,
    model.capabilities,
  ]) {
    const answer = takesImages(said);
    if (answer !== undefined) return answer;
  }
  // llama.cpp describes the one model it runs here.
  if (listed.length > 1) return false;
  const { status, body } = yield* inTime(
    server,
    exchange(server, request(server, HttpClientRequest.get, "/props")),
  );
  return status === 200 && takesImages(field(body, "modalities")) === true;
});

/** A gateway that lists models under other names writes the real one backwards after this. */
const BACKWARDS = "claude-fable-5-dd-";
const realOf = (id: string) =>
  id.startsWith(BACKWARDS) ? Array.from(id.slice(BACKWARDS.length)).reverse().join("") : undefined;
const lastPart = (id: string) => id.slice(id.lastIndexOf("/") + 1);
const spelled = (name: string) =>
  name
    .toLowerCase()
    .replaceAll(" ", "-")
    .replace(/\.0(?!\d)/g, "");

/** Whether `other` is the model `id`, maybe under its other name. */
export const isModel = (other: string, id: string) => {
  const real = realOf(other);
  return other === id || (real !== undefined && (real === id || lastPart(real) === id));
};

export const findModel = <Model extends { readonly id: string }>(
  models: ReadonlyArray<Model>,
  id: string,
) => models.find((model) => model.id === id) ?? models.find((model) => isModel(id, model.id));

/**
 * Each model once, under its real id where another entry or its name shows which that is. `own`
 * are the models the connection was set up with: they add what the server does not list.
 */
export const onceEach = <Model extends { readonly id: string; readonly name: string }>(
  listed: ReadonlyArray<Model>,
  own: ReadonlyArray<Model> = [],
): ReadonlyArray<Model> => {
  const known = new Set(
    [...listed, ...own].flatMap(({ id, name }) => {
      const real = realOf(id);
      if (real === undefined) return [id];
      return spelled(name) === spelled(real) ? [real] : [];
    }),
  );
  const idOf = ({ id, name }: Model) => {
    const real = realOf(id);
    if (real === undefined) return id;
    const named = [real, lastPart(real)].find((candidate) => known.has(candidate));
    return named ?? (spelled(name) === spelled(lastPart(real)) ? real : id);
  };
  const once = new Map<string, Model>();
  for (const model of listed) {
    const id = idOf(model);
    if (!once.has(id) || model.id === id) once.set(id, { ...model, id });
  }
  for (const model of own) {
    const id = idOf(model);
    if (!once.has(id)) once.set(id, { ...model, id });
  }
  return [...once.values()].slice(0, MAX_MODELS);
};

type Named = Pick<ProviderCatalogModel, "slug" | "aliases">;
const catalogEntry = <Entry extends Named>(catalog: ReadonlyArray<Entry>, id: string) => {
  const bare = id.slice(id.lastIndexOf("/") + 1).toLowerCase();
  return catalog.find(
    ({ slug, aliases }) =>
      slug.toLowerCase() === bare || aliases?.some((alias) => alias.toLowerCase() === bare),
  );
};

/** Whether the catalog lists `candidate` before `current`. For a model it doesn't know, nobody can say. */
export const isNewerIn =
  (catalog: ReadonlyArray<Named>) => (candidate: string, current: string) => {
    const [next, now] = [candidate, current].map((id) => catalogEntry(catalog, id));
    return next !== undefined && now !== undefined && catalog.indexOf(next) < catalog.indexOf(now);
  };

const effortsOf = (capabilities: ProviderCatalogModel["capabilities"]) => {
  const effort = capabilities?.optionDescriptors?.find(({ id }) => id === "effort");
  if (effort?.type !== "select") return [];
  const typedIntoPrompt = new Set(effort.promptInjectedValues ?? []);
  return effort.options.map(({ id }) => id).filter((id) => !typedIntoPrompt.has(id));
};

export const shortModelName = (name: string) => name.replace(/^Claude (?=\S)/, "").slice(0, 120);

export const describeModels = (
  listed: ReadonlyArray<ListedModel>,
  catalog: ReadonlyArray<ProviderCatalogModel>,
): ReadonlyArray<AiModel> => {
  const described = listed.flatMap((model) => {
    const id = model.id.trim();
    if (!id || id.length > 200) return [];
    const known = catalogEntry(catalog, id);
    const own = Option.getOrUndefined(decodeEfforts(model.capabilities))?.effort ?? {};
    const efforts = known
      ? effortsOf(known.capabilities)
      : Object.entries(own).flatMap(([level, value]) =>
          typeof value === "object" && value !== null && "supported" in value && value.supported
            ? [level]
            : [],
        );
    const name = known?.name ?? model.display_name?.trim() ?? model.name?.trim();
    return [{ id, name: shortModelName(name || id), efforts: efforts.slice(0, 10) }];
  });
  return onceEach(described);
};

/** A family is a catalog alias without a number, such as `opus`. The catalog lists the newest first. */
export const familiesOf = (
  models: ReadonlyArray<AiModel>,
  catalog: ReadonlyArray<ProviderCatalogModel>,
): ReadonlyArray<AiFamily> => {
  const names = new Set(
    catalog.flatMap(({ aliases }) => (aliases ?? []).filter((alias) => /^[a-z]+$/i.test(alias))),
  );
  return [...names].slice(0, 20).flatMap((family) => {
    for (const entry of catalog) {
      if (!entry.slug.split("-").includes(family)) continue;
      const model = models.find(({ id }) => catalogEntry(catalog, id) === entry);
      if (model === undefined) continue;
      const title = `${family.slice(0, 1).toUpperCase()}${family.slice(1)}`;
      return [{ family, name: `Latest ${title}`, modelId: model.id, modelName: model.name }];
    }
    return [];
  });
};

const Message = Schema.Struct({
  content: Schema.Array(Schema.Struct({ text: Schema.optional(Schema.String) })),
});
const Completion = Schema.Struct({
  choices: Schema.Array(
    Schema.Struct({ message: Schema.Struct({ content: Schema.NullOr(Schema.String) }) }),
  ),
});
const decodeMessage = Schema.decodeUnknownOption(Message);
const decodeCompletion = Schema.decodeUnknownOption(Completion);

export interface Question {
  readonly model: string;
  readonly effort: string | undefined;
  readonly system: string;
  readonly text: string;
}

/** The answer's text, or the HTTP status when there is none. */
export const answer = Effect.fn("modelApi.answer")(function* (
  server: ModelServer,
  api: { readonly kind: "anthropic" | "openai"; readonly prefix: string },
  { model, effort, system, text }: Question,
) {
  const [path, body] =
    api.kind === "anthropic"
      ? [
          "/v1/messages",
          {
            model,
            max_tokens: 8192,
            ...(system ? { system } : {}),
            messages: [{ role: "user", content: text }],
            ...(effort ? { output_config: { effort } } : {}),
          },
        ]
      : [
          `${api.prefix}/chat/completions`,
          {
            model,
            messages: [
              ...(system ? [{ role: "system", content: system }] : []),
              { role: "user", content: text },
            ],
            ...(effort ? { reasoning_effort: effort } : {}),
          },
        ];
  const reply = yield* exchange(
    server,
    request(server, HttpClientRequest.post, path).pipe(HttpClientRequest.bodyJsonUnsafe(body)),
  );
  if (reply.status < 200 || reply.status >= 300) return { status: reply.status };
  const said =
    api.kind === "anthropic"
      ? Option.map(decodeMessage(reply.body), ({ content }) =>
          content.map((block) => block.text ?? "").join(""),
        )
      : Option.map(
          decodeCompletion(reply.body),
          ({ choices }) => choices[0]?.message.content ?? "",
        );
  return Option.isSome(said) && said.value.trim()
    ? { text: said.value.trim() }
    : { status: reply.status };
});
