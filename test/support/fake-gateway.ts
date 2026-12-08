import { readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import type { AddressInfo } from "node:net";

/**
 * A fake model gateway at the wire (owner plan B2, 2026-12-07).
 *
 * The scripted stream (`src/agent/e2e-stream.ts`) replaces the whole provider
 * path, so request shaping, retries, SSE parsing, usage, and cost never ran in a
 * test, and the 1.2 regressions (L1-L9) all lived there. This fake answers HTTP
 * requests the way an OpenAI-compatible gateway does, with the quirks real
 * gateways have. The same handler serves:
 *
 * - vitest: `installGateway()` stubs `globalThis.fetch` (OpenRouter, Ollama) and
 *   the Obsidian mock's `requestUrl` (OpenAI-compatible), so the production
 *   request code runs unchanged;
 * - the real app: `listenGateway()` serves it on 127.0.0.1 over node `http`.
 *
 * A reply is one scripted turn per chat request, in order. Every request is
 * recorded, so a test can assert what was sent, not only what came back.
 */

export interface GatewayRequest {
  url: string;
  path: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | undefined;
}

export interface GatewayResponse {
  status: number;
  headers: Record<string, string>;
  text: string;
  /** Never answer: the request hangs until the caller gives up (a slow or dead gateway). */
  hang?: true;
}

export interface Usage {
  prompt_tokens: number;
  completion_tokens: number;
}

/** How a gateway breaks the happy shape. Each one is a real gateway behavior. */
export interface Quirks {
  /** The last chunk has no `finish_reason` (some proxies). */
  noFinishReason?: boolean;
  /** A stream with no usage chunk, even when `stream_options.include_usage` is sent. */
  noStreamUsage?: boolean;
  /** Stream SSE even when the request says `stream: false` (some proxies). */
  alwaysStream?: boolean;
  /** Answer with one `chat.completion` JSON body even for `stream: true`. */
  jsonOnly?: boolean;
  /** JSON body: `message.content` is an array of parts, not a string. */
  contentArray?: boolean;
  /** JSON body: tool call `arguments` is an object, not a JSON string. */
  objectArguments?: boolean;
  /** JSON body: a choice without `message`. */
  noMessage?: boolean;
}

/**
 * A turn may carry `when`: the gateway then gives it only to a request whose
 * body passes. Plain turns go in order; a `when` turn is the first unused one
 * that matches. A parent and its subagent ask at the same time, so a scenario
 * that fixes the order of their requests would be a flaky test.
 */
export type GatewayTurn = (
  | { kind: "text"; text: string; usage?: Usage; quirks?: Quirks }
  | { kind: "tool"; name: string; args: Record<string, unknown>; id?: string; usage?: Usage; quirks?: Quirks }
  | { kind: "error"; status: number; body: string; headers?: Record<string, string> }
  /** The gateway takes the request and never answers (timeout versus Stop). */
  | { kind: "hang" }
  /** A real answer as a gateway sent it (scripts/record-gateway.mjs). */
  | { kind: "raw"; status: number; contentType: string; body: string }
) & { when?: (body: Record<string, unknown> | undefined) => boolean };

/** Give `turn` only to a request whose body passes `predicate`. */
export const onlyWhen = (predicate: (body: Record<string, unknown> | undefined) => boolean, turn: GatewayTurn): GatewayTurn => ({ ...turn, when: predicate });

export const text = (value: string, extra: { usage?: Usage; quirks?: Quirks } = {}): GatewayTurn => ({ kind: "text", text: value, ...extra });
export const tool = (name: string, args: Record<string, unknown>, extra: { id?: string; usage?: Usage; quirks?: Quirks } = {}): GatewayTurn => ({
  kind: "tool",
  name,
  args,
  ...extra,
});
/** A recorded answer from test/fixtures/gateway/ (scripts/record-gateway.mjs). */
export function recorded(name: string): GatewayTurn {
  const fixture = JSON.parse(readFileSync(path.join("test", "fixtures", "gateway", `${name}.json`), "utf8")) as {
    status: number;
    contentType: string;
    body: string;
  };
  return { kind: "raw", status: fixture.status, contentType: fixture.contentType, body: fixture.body };
}
export const hang = (): GatewayTurn => ({ kind: "hang" });
export const fail = (status: number, body: string, headers?: Record<string, string>): GatewayTurn => ({ kind: "error", status, body, ...(headers ? { headers } : {}) });

export interface GatewayOptions {
  /** Paths that serve chat completions. Anything else is a 404 (a wrong base URL). */
  chatPaths?: string[];
  /** The `/models` list; `pricing` is per token, as OpenRouter-style gateways send it. */
  models?: Array<{ id: string; pricing?: { prompt: string; completion: string } }>;
  /** Reject a request whose body has this field with a 400 naming it, every time. */
  rejectField?: string;
}

const DEFAULT_CHAT_PATHS = ["/v1/chat/completions", "/api/v1/chat/completions", "/chat/completions"];

export class FakeGateway {
  readonly requests: GatewayRequest[] = [];
  private readonly turns: GatewayTurn[];
  private readonly used = new Set<number>();
  private served = 0;

  constructor(turns: GatewayTurn[], private readonly options: GatewayOptions = {}) {
    this.turns = [...turns];
  }

  /** The chat requests only (not `/models` probes). */
  get chatRequests(): GatewayRequest[] {
    const chat = this.options.chatPaths ?? DEFAULT_CHAT_PATHS;
    return this.requests.filter((request) => chat.includes(request.path));
  }

  handle(request: { url: string; method?: string; headers?: Record<string, string>; body?: string }): GatewayResponse {
    const url = new URL(request.url);
    const body = parseBody(request.body);
    const recorded: GatewayRequest = {
      url: request.url,
      path: url.pathname,
      method: (request.method ?? "GET").toUpperCase(),
      headers: lowerKeys(request.headers ?? {}),
      body,
    };
    this.requests.push(recorded);
    if (recorded.method === "GET" && url.pathname.endsWith("/models")) {
      return json(200, { object: "list", data: this.options.models ?? [] });
    }
    if (recorded.method !== "POST" || !(this.options.chatPaths ?? DEFAULT_CHAT_PATHS).includes(url.pathname)) {
      return { status: 404, headers: { "content-type": "text/plain" }, text: "404 page not found" };
    }
    const field = this.options.rejectField;
    if (field && body && field in body) {
      return json(400, { error: { message: `Unrecognized request argument supplied: ${field}`, type: "invalid_request_error" } });
    }
    const index = this.turns.findIndex((candidate, at) => !this.used.has(at) && (!candidate.when || candidate.when(body)));
    const turn = this.turns[index];
    if (!turn) return json(500, { error: { message: `fake gateway: no scripted turn for request ${this.served + 1}` } });
    this.used.add(index);
    this.served += 1;
    if (turn.kind === "hang") return { status: 0, headers: {}, text: "", hang: true };
    if (turn.kind === "error") return { status: turn.status, headers: { "content-type": "application/json", ...(turn.headers ?? {}) }, text: turn.body };
    if (turn.kind === "raw") return { status: turn.status, headers: { "content-type": turn.contentType }, text: turn.body };
    const quirks = turn.quirks ?? {};
    const wantsStream = (body?.stream === true || quirks.alwaysStream === true) && !quirks.jsonOnly;
    // A JSON completion always carries usage (OpenAI spec); a stream only when asked and honored.
    const includeUsage = wantsStream ? !quirks.noStreamUsage && isRecord(body?.stream_options) : true;
    const model = typeof body?.model === "string" ? body.model : "fake-model";
    return wantsStream ? sse(turn, model, includeUsage, quirks) : completion(turn, model, includeUsage, quirks);
  }
}

function completion(turn: Extract<GatewayTurn, { kind: "text" | "tool" }>, model: string, includeUsage: boolean, quirks: Quirks): GatewayResponse {
  const message: Record<string, unknown> = { role: "assistant" };
  if (turn.kind === "text") message.content = quirks.contentArray ? [{ type: "text", text: turn.text }] : turn.text;
  else {
    message.content = null;
    message.tool_calls = [
      {
        id: turn.id ?? "call_1",
        type: "function",
        function: { name: turn.name, arguments: quirks.objectArguments ? turn.args : JSON.stringify(turn.args) },
      },
    ];
  }
  const choice: Record<string, unknown> = { index: 0, finish_reason: quirks.noFinishReason ? null : turn.kind === "tool" ? "tool_calls" : "stop" };
  if (!quirks.noMessage) choice.message = message;
  return json(200, {
    id: "chatcmpl-fake",
    object: "chat.completion",
    created: 1,
    model,
    choices: [choice],
    ...(includeUsage ? { usage: usageBody(turn.usage) } : {}),
  });
}

function sse(turn: Extract<GatewayTurn, { kind: "text" | "tool" }>, model: string, includeUsage: boolean, quirks: Quirks): GatewayResponse {
  const base = { id: "chatcmpl-fake", object: "chat.completion.chunk", created: 1, model };
  const chunks: unknown[] = [];
  if (turn.kind === "text") {
    chunks.push({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: turn.text }, finish_reason: null }] });
  } else {
    const call = { index: 0, id: turn.id ?? "call_1", type: "function", function: { name: turn.name, arguments: JSON.stringify(turn.args) } };
    chunks.push({ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [call] }, finish_reason: null }] });
  }
  chunks.push({ ...base, choices: [{ index: 0, delta: {}, finish_reason: quirks.noFinishReason ? null : turn.kind === "tool" ? "tool_calls" : "stop" }] });
  if (includeUsage) chunks.push({ ...base, choices: [], usage: usageBody(turn.usage) });
  const text = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
  return { status: 200, headers: { "content-type": "text/event-stream" }, text };
}

function usageBody(usage: Usage | undefined): Record<string, number> {
  const prompt = usage?.prompt_tokens ?? 100;
  const completionTokens = usage?.completion_tokens ?? 20;
  return { prompt_tokens: prompt, completion_tokens: completionTokens, total_tokens: prompt + completionTokens };
}

function json(status: number, value: unknown): GatewayResponse {
  return { status, headers: { "content-type": "application/json" }, text: JSON.stringify(value) };
}

function parseBody(raw: string | undefined): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  try {
    const value = JSON.parse(raw) as unknown;
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function lowerKeys(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
}

function headersOf(init: RequestInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  new Headers(init?.headers).forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

/** A test-only hook the Obsidian mock's `requestUrl` calls when set. */
export interface RequestUrlHook {
  setRequestUrlHandler(handler: ((request: { url: string; method?: string; headers?: Record<string, string>; body?: string }) => Promise<GatewayResponse>) | undefined): void;
}

/**
 * Route `fetch` and the mock `requestUrl` to the gateway. Returns the undo.
 * A host the gateway does not own falls through to the real `fetch` (and the
 * offline guard).
 */
export function installGateway(gateway: FakeGateway, hook: RequestUrlHook): () => void {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (init?.signal?.aborted) throw new DOMException("This operation was aborted", "AbortError");
    const response = gateway.handle({
      url,
      method: init?.method ?? "GET",
      headers: headersOf(init),
      body: typeof init?.body === "string" ? init.body : undefined,
    });
    if (response.hang) {
      // An open connection that never answers; only the caller's signal ends it.
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("This operation was aborted", "AbortError")), { once: true });
      });
    }
    return new Response(response.text, { status: response.status, headers: response.headers });
  }) as typeof fetch;
  hook.setRequestUrlHandler(async (request) => {
    const response = gateway.handle(request);
    // Obsidian's requestUrl takes no signal: a hung gateway never settles.
    if (response.hang) return new Promise<never>(() => undefined);
    return response;
  });
  return () => {
    globalThis.fetch = realFetch;
    hook.setRequestUrlHandler(undefined);
  };
}

/** Serve the gateway over HTTP on 127.0.0.1 (the real-app tier). */
export async function listenGateway(gateway: FakeGateway): Promise<{ origin: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => {
      raw += chunk.toString("utf8");
    });
    req.on("end", () => {
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(req.headers)) if (typeof value === "string") headers[key] = value;
      const response = gateway.handle({ url: `http://127.0.0.1${req.url ?? "/"}`, method: req.method, headers, body: raw || undefined });
      if (response.hang) return; // leave the connection open; close() ends it
      res.writeHead(response.status, response.headers);
      res.end(response.text);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    // Obsidian keeps connections alive; close them, or close() waits for the idle timeout.
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
