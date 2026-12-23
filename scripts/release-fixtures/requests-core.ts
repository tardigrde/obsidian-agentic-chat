/**
 * The request table for the differential N-1 test (test plan B4). It has no
 * imports from `src/`: the caller passes the code under test in, so the same
 * file runs in a checkout of an old release (capture) and at HEAD (the diff).
 *
 *   capture: scripts/release-fixtures/requests.spec.ts, copied into a tag by
 *            `npm run capture:release-fixtures -- <tag> --requests`
 *   diff:    test/acceptance/release-requests.test.ts
 *
 * Each case builds the model and stream function the way the plugin does, sends
 * one turn through a stub network, and records what went over the wire: URL,
 * method, header names (the value of `authorization` is never kept), and the
 * JSON body. A stub reply is the smallest valid one, so the stream ends.
 */

export interface RecordedRequest {
  url: string;
  method: string;
  /** Lower-case names to values; `authorization` is "present". SDK noise is dropped. */
  headers: Record<string, string>;
  body: unknown;
}

export type ProviderId = "openrouter" | "ollama" | "openai-compatible";
/** The `thinkingLevel` a release stored in data.json. A 1.1 OpenAI-compatible or Ollama model offered only "off". */
export type StoredThinking = "off" | "high";

export interface RequestCase {
  id: string;
  provider: ProviderId;
  /** Only for `openai-compatible`: the stored base URL. */
  baseUrl?: string;
  tool: boolean;
  stored: StoredThinking;
}

const GATEWAY = "http://127.0.0.1:4010";
const COMPATIBLE_URLS: Array<[string, string]> = [
  ["v1", `${GATEWAY}/v1`],
  ["bare-endpoint", `${GATEWAY}/chat/completions`],
  ["server-root", GATEWAY],
  ["api", `${GATEWAY}/api`],
];

function build(): RequestCase[] {
  const shapes: Array<{ id: string; provider: ProviderId; baseUrl?: string }> = [
    { id: "openrouter", provider: "openrouter" },
    { id: "ollama", provider: "ollama" },
    ...COMPATIBLE_URLS.map(([name, baseUrl]) => ({ id: `openai-compatible-${name}`, provider: "openai-compatible" as const, baseUrl })),
  ];
  const cases: RequestCase[] = [];
  for (const shape of shapes) {
    // Before 1.2 only OpenRouter models offered an effort level; the others stored "off".
    const levels: StoredThinking[] = shape.provider === "openrouter" ? ["off", "high"] : ["off"];
    for (const tool of [false, true]) {
      for (const stored of levels) {
        cases.push({ ...shape, id: `${shape.id}/${tool ? "tool" : "no-tool"}/stored-${stored}`, tool, stored });
      }
    }
  }
  return cases;
}

export const REQUEST_CASES: readonly RequestCase[] = build();

/** The code under test, handed in by the caller (a release checkout or HEAD). */
export interface RequestDeps {
  /**
   * The model and the reasoning level one turn uses, from the stored settings, as
   * the plugin of that release works them out (a per-release adapter: 1.1 builds
   * the model from the config alone; 1.2 clamps the stored choice first).
   * `level` is what the agent loop passes as `reasoning`; "off" means none.
   */
  prepare: (config: Record<string, unknown>, stored: StoredThinking) => { model: Record<string, unknown>; level: string };
  /** `AgentStreamRuntime`: `new Runtime({ getSettings }).buildStreamFn()`. */
  AgentStreamRuntime: new (options: { getSettings: () => unknown }) => {
    buildStreamFn(): (model: never, context: never, options: never) => AsyncIterable<unknown> & { result(): Promise<unknown> };
  };
  /** The release's own defaults, so the settings the runtime reads exist. */
  defaultSettings: unknown;
  /** Where the stubs below write. */
  requests: RecordedRequest[];
}

const NOISE = /^(user-agent|x-stainless-.*|accept-encoding|accept-language|connection|content-length|host|sec-fetch-mode)$/;

export function normalizeHeaders(raw: Record<string, string> | Headers | [string, string][] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  const pairs = raw instanceof Headers ? [...raw.entries()] : Array.isArray(raw) ? raw : Object.entries(raw ?? {});
  for (const [name, value] of pairs) {
    const key = name.toLowerCase();
    if (NOISE.test(key)) continue;
    out[key] = key === "authorization" ? "present" : String(value);
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

function parseBody(raw: unknown): unknown {
  if (typeof raw !== "string") return raw ?? null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

const COMPLETION = {
  id: "stub-1",
  object: "chat.completion",
  created: 0,
  model: "stub",
  choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
};

function sse(): string {
  const chunk = (delta: unknown, finish: string | null, usage?: unknown) =>
    `data: ${JSON.stringify({ id: "stub-1", object: "chat.completion.chunk", created: 0, model: "stub", choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`;
  return (
    chunk({ role: "assistant", content: "ok" }, null) +
    chunk({}, "stop", { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }) +
    "data: [DONE]\n\n"
  );
}

/** A `fetch` replacement for the SDK path (OpenRouter, Ollama): records, answers with SSE or JSON. */
export function stubFetch(requests: RecordedRequest[]): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : undefined;
    const url = request ? request.url : String(input);
    const raw = request ? await request.clone().text() : init?.body;
    const headers = request ? request.headers : (init?.headers as Record<string, string> | Headers | undefined);
    const body = parseBody(raw);
    requests.push({ url, method: (request?.method ?? init?.method ?? "GET").toUpperCase(), headers: normalizeHeaders(headers), body });
    const stream = (body as { stream?: boolean } | null)?.stream === true;
    return stream
      ? new Response(sse(), { status: 200, headers: { "content-type": "text/event-stream" } })
      : new Response(JSON.stringify(COMPLETION), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

/** A `requestUrl` replacement (the OpenAI-compatible path inside Obsidian). */
export function stubRequestUrl(requests: RecordedRequest[]): (request: string | Record<string, unknown>) => Promise<unknown> {
  return async (request) => {
    const params = typeof request === "string" ? { url: request } : request;
    requests.push({
      url: String(params.url),
      method: String(params.method ?? "GET").toUpperCase(),
      headers: normalizeHeaders(params.headers as Record<string, string> | undefined),
      body: parseBody(params.body),
    });
    const stream = (parseBody(params.body) as { stream?: boolean } | null)?.stream === true;
    const text = stream ? sse() : JSON.stringify(COMPLETION);
    return { status: 200, headers: { "content-type": stream ? "text/event-stream" : "application/json" }, text, json: stream ? null : COMPLETION, arrayBuffer: new TextEncoder().encode(text).buffer };
  };
}

const READ_TOOL = {
  name: "read",
  description: "Read a note.",
  parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
};

/** Run one case; returns only the chat-completion requests it sent. */
export async function runRequestCase(testCase: RequestCase, deps: RequestDeps): Promise<RecordedRequest[]> {
  deps.requests.length = 0;
  const config = {
    provider: testCase.provider,
    modelId: testCase.provider === "ollama" ? "llama3.2" : "vendor/model-x",
    privacy: { denyDataCollection: true, requireZDR: true, allowFallbacks: true },
    ollamaBaseUrl: "http://localhost:11434",
    openaiCompatibleBaseUrl: testCase.baseUrl ?? `${GATEWAY}/v1`,
  };
  const { model, level } = deps.prepare(config, testCase.stored);
  // HEAD takes the key from the settings, and only for the server they name; releases take the one passed below.
  const settings = {
    ...(deps.defaultSettings as Record<string, unknown>),
    openrouterApiKey: "stub-key",
    openaiCompatibleApiKey: "stub-key",
    openaiCompatibleBaseUrl: config.openaiCompatibleBaseUrl,
  };
  const stream = new deps.AgentStreamRuntime({ getSettings: () => settings }).buildStreamFn();
  // pi 1.x carries the instructions and the tool set as the leading system message.
  const context = {
    messages: [
      { role: "system", content: "You are a test.", ...(testCase.tool ? { toolsAdded: [READ_TOOL] } : {}) },
      { role: "user", content: "hi", timestamp: 0 },
    ],
  };
  const events = stream(model as never, context as never, {
    apiKey: "stub-key",
    ...(level === "off" ? {} : { reasoning: level }),
  } as never);
  for await (const event of events) void event;
  await events.result();
  return deps.requests.filter((request) => request.method === "POST");
}
