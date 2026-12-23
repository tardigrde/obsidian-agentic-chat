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
  /** OpenRouter-style billed cost (`usage.cost` with `is_byok` / `cost_details`). */
  cost?: number;
  isByok?: boolean;
  costDetails?: { upstream_inference_cost: number | null; upstream_inference_prompt_cost: number; upstream_inference_completions_cost: number };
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
  /** Responses only: the stream ends `response.incomplete` (max output tokens). */
  incomplete?: boolean;
  /** Responses only: the stream ends with no terminal event at all. */
  noCompleted?: boolean;
  /** Responses only: the stream ends `response.failed` with an error. */
  failed?: boolean;
  /** Responses only: the reasoning `output_item.done` omits `encrypted_content`; only the terminal response carries it. */
  reasoningDoneWithoutEncrypted?: boolean;
  /** Responses only: error message of a `failed` response (default "the gateway failed the response"). */
  failedMessage?: string;
}

/**
 * A turn may carry `when`: the gateway then gives it only to a request whose
 * body passes. Plain turns go in order; a `when` turn is the first unused one
 * that matches. A parent and its subagent ask at the same time, so a scenario
 * that fixes the order of their requests would be a flaky test.
 */
export interface ToolCallSpec {
  name: string;
  args: Record<string, unknown>;
  /** Default `call_<n>` (1-based position in the turn). */
  id?: string;
}

export type GatewayTurn = (
  | { kind: "text"; text: string; usage?: Usage; quirks?: Quirks; reasoning?: string }
  | { kind: "tool"; name: string; args: Record<string, unknown>; id?: string; usage?: Usage; quirks?: Quirks; reasoning?: string }
  /** Several tool calls in one reply. */
  | { kind: "tools"; calls: ToolCallSpec[]; usage?: Usage; quirks?: Quirks; reasoning?: string }
  /** Text, then tool calls, in one reply. */
  | { kind: "mixed"; text: string; calls: ToolCallSpec[]; usage?: Usage; quirks?: Quirks; reasoning?: string }
  | { kind: "error"; status: number; body: string; headers?: Record<string, string> }
  /** The gateway takes the request and never answers (timeout versus Stop). */
  | { kind: "hang" }
  /** A real answer as a gateway sent it (scripts/record-gateway.mjs). */
  | { kind: "raw"; status: number; contentType: string; body: string }
) & {
  when?: (body: Record<string, unknown> | undefined) => boolean;
  /** The request is recorded at once; the answer waits for `gateway.release()`. */
  hold?: true;
  /** A streaming answer ends after this many chunks, with no finish_reason and no [DONE]. */
  breakAfter?: number;
};

/** Give `turn` only to a request whose body passes `predicate`. */
export const onlyWhen = (predicate: (body: Record<string, unknown> | undefined) => boolean, turn: GatewayTurn): GatewayTurn => ({ ...turn, when: predicate });

type TurnExtra = { usage?: Usage; quirks?: Quirks; reasoning?: string };
export const text = (value: string, extra: TurnExtra = {}): GatewayTurn => ({ kind: "text", text: value, ...extra });
export const tools = (calls: ToolCallSpec[], extra: TurnExtra = {}): GatewayTurn => ({ kind: "tools", calls, ...extra });
export const mixed = (value: string, calls: ToolCallSpec[], extra: TurnExtra = {}): GatewayTurn => ({ kind: "mixed", text: value, calls, ...extra });
/** The request is recorded at once; the answer waits for `gateway.release()` (the oldest) or `release(n)` (chat request number n, 1-based). */
export const held = (turn: GatewayTurn): GatewayTurn => ({ ...turn, hold: true });
/** A dropped connection: the stream sends `chunks` chunks, then ends with no finish_reason and no [DONE]. Streaming requests only. */
export const breakAfter = (turn: GatewayTurn, chunks: number): GatewayTurn => ({ ...turn, breakAfter: chunks });
export const tool = (name: string, args: Record<string, unknown>, extra: TurnExtra & { id?: string } = {}): GatewayTurn => ({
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
  /** Paths that serve the Responses API (`POST /responses`); turns answer in that shape. */
  responsesPaths?: string[];
  /** The `/models` list; `pricing` is per token, `reasoning` says which efforts the model takes, as OpenRouter-style gateways send them. */
  models?: Array<{ id: string; context_length?: number; pricing?: { prompt: string; completion: string }; reasoning?: { supported_efforts: string[]; default_effort?: string } }>;
  /** Reject a request whose body has this field with a 400 naming it, every time. */
  rejectField?: string;
}

/** Captured at import, before a test installs fake timers: a timeout here must be real time. */
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;

const DEFAULT_CHAT_PATHS = ["/v1/chat/completions", "/api/v1/chat/completions", "/chat/completions"];
const DEFAULT_RESPONSES_PATHS = ["/v1/responses", "/api/v1/responses", "/responses"];

export class FakeGateway {
  readonly requests: GatewayRequest[] = [];
  private readonly turns: GatewayTurn[];
  private readonly used = new Set<number>();
  private served = 0;
  private readonly heldAnswers: Array<{ number: number; resolve: (response: GatewayResponse) => void; response: GatewayResponse }> = [];
  private readonly waiters: Array<() => void> = [];
  /** Set by `route` when the matched turn is held: its chat-request number. */
  private holdNumber: number | undefined;

  constructor(turns: GatewayTurn[], private readonly options: GatewayOptions = {}) {
    this.turns = [...turns];
  }

  /** The chat requests only (not `/models` probes): completions and Responses alike. */
  get chatRequests(): GatewayRequest[] {
    const chat = [...(this.options.chatPaths ?? DEFAULT_CHAT_PATHS), ...(this.options.responsesPaths ?? DEFAULT_RESPONSES_PATHS)];
    return this.requests.filter((request) => chat.includes(request.path));
  }

  /** Resolves when at least `count` chat requests have arrived; rejects after `timeoutMs` (default 5000). */
  waitForRequests(count: number, options: { timeoutMs?: number } = {}): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const check = (): boolean => this.chatRequests.length >= count;
      if (check()) return resolve();
      const timer = realSetTimeout(() => {
        this.waiters.splice(this.waiters.indexOf(onArrival), 1);
        reject(new Error(`fake gateway: waiting for ${count} chat request(s), only ${this.chatRequests.length} arrived`));
      }, options.timeoutMs ?? 5000);
      const onArrival = (): void => {
        if (!check()) return;
        realClearTimeout(timer);
        this.waiters.splice(this.waiters.indexOf(onArrival), 1);
        resolve();
      };
      this.waiters.push(onArrival);
    });
  }

  /** Answer a held request: the oldest, or the one with chat-request number `n` (1-based). */
  release(n?: number): void {
    const at = n === undefined ? 0 : this.heldAnswers.findIndex((held) => held.number === n);
    const entry = at >= 0 ? this.heldAnswers.splice(at, 1)[0] : undefined;
    if (!entry) throw new Error(`fake gateway: no held request${n === undefined ? "" : ` number ${n}`} to release`);
    entry.resolve(entry.response);
  }

  async handle(request: { url: string; method?: string; headers?: Record<string, string>; body?: string }): Promise<GatewayResponse> {
    this.holdNumber = undefined;
    const response = this.route(request);
    const number = this.holdNumber;
    for (const waiter of [...this.waiters]) waiter();
    if (number === undefined) return response;
    return new Promise<GatewayResponse>((resolve) => this.heldAnswers.push({ number, resolve, response }));
  }

  private route(request: { url: string; method?: string; headers?: Record<string, string>; body?: string }): GatewayResponse {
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
    const isResponses = (this.options.responsesPaths ?? DEFAULT_RESPONSES_PATHS).includes(url.pathname);
    if (recorded.method !== "POST" || !(isResponses || (this.options.chatPaths ?? DEFAULT_CHAT_PATHS).includes(url.pathname))) {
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
    if (turn.hold) this.holdNumber = this.chatRequests.length;
    if (turn.kind === "hang") return { status: 0, headers: {}, text: "", hang: true };
    if (turn.kind === "error") return { status: turn.status, headers: { "content-type": "application/json", ...(turn.headers ?? {}) }, text: turn.body };
    if (turn.kind === "raw") return { status: turn.status, headers: { "content-type": turn.contentType }, text: turn.body };
    const quirks = turn.quirks ?? {};
    const wantsStream = (body?.stream === true || quirks.alwaysStream === true) && !quirks.jsonOnly;
    // A JSON completion always carries usage (OpenAI spec); a stream only when asked and honored.
    const includeUsage = wantsStream ? !quirks.noStreamUsage && isRecord(body?.stream_options) : true;
    const model = typeof body?.model === "string" ? body.model : "fake-model";
    if (turn.breakAfter !== undefined && !wantsStream) throw new Error("fake gateway: breakAfter needs a streaming request (stream: true)");
    if (isResponses) return wantsStream ? responsesSse(turn, model, quirks, turn.breakAfter) : json(200, responsesBody(turn, model, quirks));
    return wantsStream ? sse(turn, model, includeUsage, quirks, turn.breakAfter) : completion(turn, model, includeUsage, quirks);
  }
}

type ContentTurn = Extract<GatewayTurn, { kind: "text" | "tool" | "tools" | "mixed" }>;

/** The text of a turn (if any) and its tool calls, in one shape. */
function parts(turn: ContentTurn): { text?: string; calls: ToolCallSpec[] } {
  if (turn.kind === "text") return { text: turn.text, calls: [] };
  if (turn.kind === "tool") return { calls: [{ name: turn.name, args: turn.args, id: turn.id }] };
  if (turn.kind === "tools") return { calls: turn.calls };
  return { text: turn.text, calls: turn.calls };
}

function completion(turn: ContentTurn, model: string, includeUsage: boolean, quirks: Quirks): GatewayResponse {
  const { text: content, calls } = parts(turn);
  const message: Record<string, unknown> = { role: "assistant" };
  message.content = content === undefined ? null : quirks.contentArray ? [{ type: "text", text: content }] : content;
  if (turn.reasoning) message.reasoning_content = turn.reasoning;
  if (calls.length > 0) {
    message.tool_calls = calls.map((call, at) => ({
      id: call.id ?? `call_${at + 1}`,
      type: "function",
      function: { name: call.name, arguments: quirks.objectArguments ? call.args : JSON.stringify(call.args) },
    }));
  }
  const choice: Record<string, unknown> = { index: 0, finish_reason: quirks.noFinishReason ? null : calls.length > 0 ? "tool_calls" : "stop" };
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

function sse(turn: ContentTurn, model: string, includeUsage: boolean, quirks: Quirks, breakAt?: number): GatewayResponse {
  const base = { id: "chatcmpl-fake", object: "chat.completion.chunk", created: 1, model };
  const { text: content, calls } = parts(turn);
  const chunks: unknown[] = [];
  const delta = (value: Record<string, unknown>) => ({ ...base, choices: [{ index: 0, delta: value, finish_reason: null }] });
  if (turn.reasoning) chunks.push(delta({ role: "assistant", reasoning_content: turn.reasoning }));
  if (content !== undefined) chunks.push(delta({ role: "assistant", content }));
  calls.forEach((call, at) => {
    const spec = { index: at, id: call.id ?? `call_${at + 1}`, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } };
    chunks.push(delta({ role: "assistant", tool_calls: [spec] }));
  });
  chunks.push({ ...base, choices: [{ index: 0, delta: {}, finish_reason: quirks.noFinishReason ? null : calls.length > 0 ? "tool_calls" : "stop" }] });
  if (includeUsage) chunks.push({ ...base, choices: [], usage: usageBody(turn.usage) });
  const body = (list: unknown[]): string => list.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("");
  // A dropped connection: some chunks, then nothing (no finish_reason, no [DONE]).
  const text = breakAt === undefined ? `${body(chunks)}data: [DONE]\n\n` : body(chunks.slice(0, breakAt));
  return { status: 200, headers: { "content-type": "text/event-stream" }, text };
}

function usageBody(usage: Usage | undefined): Record<string, unknown> {
  const prompt = usage?.prompt_tokens ?? 100;
  const completionTokens = usage?.completion_tokens ?? 20;
  return {
    prompt_tokens: prompt,
    completion_tokens: completionTokens,
    total_tokens: prompt + completionTokens,
    ...(usage?.cost !== undefined ? { cost: usage.cost, is_byok: usage.isByok ?? false, cost_details: usage.costDetails ?? null } : {}),
  };
}

/** The Responses `response` object for a turn: output items in Responses names, usage in Responses names (#587). */
function responsesBody(turn: ContentTurn, model: string, quirks: Quirks): Record<string, unknown> {
  const { text: content, calls } = parts(turn);
  const output: Array<Record<string, unknown>> = [];
  if (turn.reasoning) {
    output.push({
      type: "reasoning",
      id: `rs_${output.length + 1}`,
      summary: [{ type: "summary_text", text: turn.reasoning }],
      encrypted_content: `enc-${output.length + 1}`,
    });
  }
  if (content !== undefined) {
    output.push({
      type: "message",
      id: `msg_${output.length + 1}`,
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: content, annotations: [] }],
    });
  }
  for (const [at, call] of calls.entries()) {
    output.push({
      type: "function_call",
      id: `fc_${output.length + 1}`,
      call_id: call.id ?? `call_${at + 1}`,
      name: call.name,
      arguments: JSON.stringify(call.args),
      status: "completed",
    });
  }
  const prompt = turn.usage?.prompt_tokens ?? 100;
  const completionTokens = turn.usage?.completion_tokens ?? 20;
  const usage: Record<string, unknown> = {
    input_tokens: prompt,
    output_tokens: completionTokens,
    total_tokens: prompt + completionTokens,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens_details: { reasoning_tokens: 0 },
    ...(turn.usage?.cost !== undefined
      ? { cost: turn.usage.cost, is_byok: turn.usage.isByok ?? false, cost_details: turn.usage.costDetails ?? null }
      : {}),
  };
  const status = quirks.failed ? "failed" : quirks.incomplete ? "incomplete" : "completed";
  return {
    id: "resp_fake",
    object: "response",
    status,
    model,
    output,
    usage,
    ...(status === "incomplete" ? { incomplete_details: { reason: "max_output_tokens" } } : {}),
    ...(status === "failed" ? { error: { code: "server_error", message: quirks.failedMessage ?? "the gateway failed the response" } } : {}),
  };
}

/** Split a delta payload into a few chunks (real gateways never send it whole). */
function splitChunks(text: string): string[] {
  if (text.length <= 1) return text ? [text] : [];
  const parts = Math.min(3, text.length);
  const size = Math.ceil(text.length / parts);
  const chunks: string[] = [];
  for (let at = 0; at < text.length; at += size) chunks.push(text.slice(at, at + size));
  return chunks;
}

/** The `output_item.added` form of an item: same ids, empty payload, in progress. */
function runningItem(item: Record<string, unknown>): Record<string, unknown> {
  if (item.type === "message") return { ...item, status: "in_progress", content: [] };
  if (item.type === "function_call") return { ...item, status: "in_progress", arguments: "" };
  if (item.type === "reasoning") return { ...item, summary: [] };
  return item;
}

/** A Responses SSE stream: created, per-item added/delta/done, then the terminal event (unless the quirk drops it). */
function responsesSse(turn: ContentTurn, model: string, quirks: Quirks, breakAt?: number): GatewayResponse {
  const final = responsesBody(turn, model, quirks);
  const output = final.output as Array<Record<string, unknown>>;
  const events: Array<Record<string, unknown>> = [
    { type: "response.created", response: { ...final, status: "in_progress", output: [] } },
    { type: "response.in_progress", response: { ...final, status: "in_progress", output: [] } },
  ];
  output.forEach((item, index) => {
    events.push({ type: "response.output_item.added", output_index: index, item: runningItem(item) });
    // Deltas arrive in several chunks, as real gateways split them; the done
    // item still carries the whole payload, which pi-ai folds over the deltas.
    if (item.type === "message") {
      const text = (item.content as Array<{ text: string }>)[0]?.text ?? "";
      for (const delta of splitChunks(text)) {
        events.push({ type: "response.output_text.delta", output_index: index, content_index: 0, delta });
      }
    } else if (item.type === "function_call") {
      for (const delta of splitChunks(String(item.arguments ?? ""))) {
        events.push({
          type: "response.function_call_arguments.delta",
          output_index: index,
          call_id: item.call_id,
          name: item.name,
          delta,
        });
      }
    } else if (item.type === "reasoning") {
      const text = (item.summary as Array<{ text: string }>)[0]?.text ?? "";
      for (const delta of splitChunks(text)) {
        events.push({ type: "response.reasoning_summary_text.delta", output_index: index, delta });
      }
    }
    const doneItem =
      item.type === "reasoning" && quirks.reasoningDoneWithoutEncrypted ? Object.fromEntries(Object.entries(item).filter(([key]) => key !== "encrypted_content")) : item;
    events.push({ type: "response.output_item.done", output_index: index, item: doneItem });
  });
  if (quirks.failed) events.push({ type: "response.failed", response: final });
  else if (!quirks.noCompleted) events.push({ type: quirks.incomplete ? "response.incomplete" : "response.completed", response: final });
  const list = breakAt === undefined ? events : events.slice(0, breakAt);
  const text = list.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
  return { status: 200, headers: { "content-type": "text/event-stream" }, text };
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
    const response = await gateway.handle({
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
    const response = await gateway.handle(request);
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
      void gateway.handle({ url: `http://127.0.0.1${req.url ?? "/"}`, method: req.method, headers, body: raw || undefined }).then(
        (response) => {
          if (response.hang) return; // leave the connection open; close() ends it
          res.writeHead(response.status, response.headers);
          res.end(response.text);
        },
        (error: unknown) => {
          res.writeHead(500, { "content-type": "text/plain" });
          res.end(error instanceof Error ? error.message : String(error));
        },
      );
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
