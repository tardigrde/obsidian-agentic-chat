/**
 * Loopback translator between the plugin's completions requests and a
 * Responses-only endpoint (any vendor that serves only `POST /v1/responses`).
 *
 * The plugin speaks chat-completions to this proxy; the proxy speaks
 * Responses upstream. The real API key lives only in this process: the
 * plugin settings get a placeholder, and this server binds loopback
 * only, unlike the fixture servers, because it forwards a billed key.
 * Translation is a whitelist: the endpoint rejects unknown parameters
 * with 400, so only mapped fields cross. Generic completions-only fields
 * (strict schemas, stop sequences, JSON mode, streaming) are not mapped;
 * this adapter serves the plugin's eval path, not arbitrary clients.
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface ResponsesProxy {
  /** Base URL for the plugin settings, including the `/v1` path. */
  url: string;
  port: number;
  close: () => Promise<void>;
}

export interface ResponsesProxyOptions {
  apiKey: string;
  /** Per-run token the plugin must present; required. Requests without it get 401. */
  expectedToken: string;
  /** Upstream call cap for this proxy's lifetime; over-cap requests get 429 before any upstream call. */
  maxRequests?: number;
  /** Upstream token cap (input+output from Responses usage) for this proxy's lifetime. */
  maxTokens?: number;
  /** Reasoning effort to force upstream (the plugin clamps xhigh/max to high on the wire). */
  effortOverride?: string;
  /** Context window advertised on /models. Default 128000. */
  contextLength?: number;
  /** Full upstream Responses endpoint, for example `https://host/v1/responses`. */
  upstreamUrl: string;
  model: string;
  fetchImpl?: typeof fetch;
  port?: number;
}

const MAX_BODY_BYTES = 16 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 180_000;
const REASONING_EFFORTS = new Set(["minimal", "low", "medium", "high", "xhigh", "max"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (isRecord(part) && typeof part["text"] === "string" ? part["text"] : ""))
    .join("");
}

function userContent(content: unknown): Array<Record<string, unknown>> {
  if (typeof content === "string") return [{ type: "input_text", text: content }];
  if (!Array.isArray(content)) return [];
  const parts: Array<Record<string, unknown>> = [];
  for (const part of content) {
    if (!isRecord(part)) continue;
    if (part["type"] === "text" && typeof part["text"] === "string") {
      parts.push({ type: "input_text", text: part["text"] });
    } else if (part["type"] === "image_url" && isRecord(part["image_url"]) && typeof part["image_url"]["url"] === "string") {
      parts.push({ type: "input_image", image_url: part["image_url"]["url"] });
    }
  }
  return parts;
}

function functionCallItem(call: unknown, fallbackId: string): Record<string, unknown> | undefined {
  if (!isRecord(call)) return undefined;
  const fn = isRecord(call["function"]) ? call["function"] : call;
  const name = typeof fn["name"] === "string" ? fn["name"] : undefined;
  if (!name) return undefined;
  const args = fn["arguments"];
  return {
    type: "function_call",
    call_id: typeof call["id"] === "string" ? call["id"] : fallbackId,
    name,
    arguments: typeof args === "string" ? args : JSON.stringify(args ?? {}),
  };
}

/** Map one completions request body to a Responses request body. Throws on a malformed body. */
export function completionsToResponses(body: unknown, fallbackModel = ""): Record<string, unknown> {
  if (!isRecord(body)) throw new Error("request body must be a JSON object");
  const messages = Array.isArray(body["messages"]) ? body["messages"] : [];
  const input: Array<Record<string, unknown>> = [];
  messages.forEach((message, at) => {
    if (!isRecord(message)) return;
    const role = message["role"];
    if (role === "system" || role === "developer") {
      input.push({ role, content: [{ type: "input_text", text: textOf(message["content"]) }] });
    } else if (role === "user") {
      input.push({ role: "user", content: userContent(message["content"]) });
    } else if (role === "assistant") {
      const text = textOf(message["content"]);
      if (text) input.push({ role: "assistant", content: [{ type: "output_text", text }] });
      const calls = Array.isArray(message["tool_calls"]) ? message["tool_calls"] : [];
      calls.forEach((call, index) => {
        const item = functionCallItem(call, `call_${at}_${index}`);
        if (item) input.push(item);
      });
    } else if (role === "tool" || role === "function") {
      input.push({
        type: "function_call_output",
        call_id: typeof message["tool_call_id"] === "string" ? message["tool_call_id"] : String(message["name"] ?? ""),
        output: textOf(message["content"]),
      });
    }
  });

  const tools: Array<Record<string, unknown>> = [];
  for (const tool of Array.isArray(body["tools"]) ? body["tools"] : []) {
    if (!isRecord(tool) || tool["type"] !== "function") continue;
    const fn = isRecord(tool["function"]) ? tool["function"] : tool;
    if (typeof fn["name"] !== "string") continue;
    tools.push({
      type: "function",
      name: fn["name"],
      ...(typeof fn["description"] === "string" ? { description: fn["description"] } : {}),
      ...(isRecord(fn["parameters"]) ? { parameters: fn["parameters"] } : {}),
    });
  }

  const toolChoice = ((): unknown => {
    const choice = body["tool_choice"];
    if (typeof choice === "string") return choice;
    if (isRecord(choice) && choice["type"] === "function") {
      const fn = isRecord(choice["function"]) ? choice["function"] : choice;
      if (typeof fn["name"] === "string") return { type: "function", name: fn["name"] };
    }
    return undefined;
  })();

  const effort = typeof body["reasoning_effort"] === "string" ? body["reasoning_effort"] : undefined;
  const rawMax = body["max_completion_tokens"] ?? body["max_tokens"];
  if (rawMax !== undefined && (typeof rawMax !== "number" || !Number.isInteger(rawMax) || rawMax <= 0)) {
    throw new Error("max token field must be a positive integer.");
  }
  const maxTokens = rawMax as number | undefined;
  const temperature = body["temperature"];
  if (temperature !== undefined && (typeof temperature !== "number" || !Number.isFinite(temperature) || temperature < 0 || temperature > 2)) {
    throw new Error("temperature must be a finite number between 0 and 2.");
  }
  const topP = body["top_p"];
  if (topP !== undefined && (typeof topP !== "number" || !Number.isFinite(topP) || topP < 0 || topP > 1)) {
    throw new Error("top_p must be a finite number between 0 and 1.");
  }
  return {
    model: typeof body["model"] === "string" && body["model"] ? body["model"] : fallbackModel,
    input,
    stream: false,
    ...(tools.length > 0 ? { tools } : {}),
    ...(tools.length > 0 && toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
    ...(temperature !== undefined ? { temperature } : {}),
    ...(topP !== undefined ? { top_p: topP } : {}),
    ...(effort !== undefined && REASONING_EFFORTS.has(effort) ? { reasoning: { effort } } : {}),
    ...(typeof maxTokens === "number" && maxTokens > 0 ? { max_output_tokens: maxTokens } : {}),
  };
}

/** Map one Responses JSON body back to a completions body the plugin library reads. */
export function responsesToCompletions(doc: unknown, requestedModel: string): Record<string, unknown> {
  if (!isRecord(doc)) throw new Error("upstream answer must be a JSON object");
  if (doc["status"] === "failed" || doc["error"]) {
    throw new Error("upstream response failed");
  }
  const docStatus = typeof doc["status"] === "string" ? doc["status"] : undefined;
  if (docStatus !== undefined && docStatus !== "completed" && docStatus !== "incomplete") {
    throw new Error(`upstream status is not final: ${docStatus}`);
  }
  const textParts: string[] = [];
  const toolCalls: Array<Record<string, unknown>> = [];
  const seenIds = new Set<string>();
  const outputs = Array.isArray(doc["output"]) ? doc["output"] : [];
  if (docStatus === "incomplete" && outputs.some((item) => isRecord(item) && item["type"] === "function_call")) {
    throw new Error("incomplete response carries a partial function call");
  }
  for (const [itemIndex, item] of outputs.entries()) {
    if (!isRecord(item)) continue;
    if (item["type"] === "message") {
      for (const part of Array.isArray(item["content"]) ? item["content"] : []) {
        if (isRecord(part) && part["type"] === "refusal") throw new Error("upstream refused the request");
        if (isRecord(part) && typeof part["text"] === "string") textParts.push(part["text"]);
      }
    } else if (item["type"] === "function_call") {
      if (typeof item["status"] === "string" && item["status"] !== "completed") {
        throw new Error("function call item is not completed");
      }
      const baseId =
        typeof item["call_id"] === "string" && item["call_id"]
          ? item["call_id"]
          : typeof item["id"] === "string" && item["id"]
            ? item["id"]
            : `call_${itemIndex}`;
      let callId = baseId;
      let suffix = 2;
      while (seenIds.has(callId)) {
        callId = `${baseId}_${suffix}`;
        suffix += 1;
      }
      seenIds.add(callId);
      const mapped = functionCallItem(
        { id: callId, function: { name: item["name"], arguments: item["arguments"] } },
        callId,
      );
      if (mapped) {
        toolCalls.push({
          id: callId,
          type: "function",
          function: { name: mapped["name"], arguments: mapped["arguments"] },
        });
      }
    }
  }
  const usage = isRecord(doc["usage"]) ? doc["usage"] : {};
  const cachedTokens = isRecord(usage["input_tokens_details"]) ? usage["input_tokens_details"]["cached_tokens"] : undefined;
  const reasoningTokens = isRecord(usage["output_tokens_details"]) ? usage["output_tokens_details"]["reasoning_tokens"] : undefined;
  const promptTokens = typeof usage["input_tokens"] === "number" ? usage["input_tokens"] : 0;
  const completionTokens = typeof usage["output_tokens"] === "number" ? usage["output_tokens"] : 0;
  const totalTokens = typeof usage["total_tokens"] === "number" ? usage["total_tokens"] : promptTokens + completionTokens;
  const text = textParts.join("");
  return {
    id: typeof doc["id"] === "string" ? doc["id"] : "chatcmpl-responses-proxy",
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: typeof doc["model"] === "string" ? doc["model"] : requestedModel,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: toolCalls.length > 0 && !text ? null : text,
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        },
        finish_reason:
          toolCalls.length > 0 ? "tool_calls" : doc["status"] === "incomplete" ? "length" : "stop",
      },
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: totalTokens,
      ...(typeof cachedTokens === "number" ? { prompt_tokens_details: { cached_tokens: cachedTokens } } : {}),
      ...(typeof reasoningTokens === "number" ? { completion_tokens_details: { reasoning_tokens: reasoningTokens } } : {}),
    },
  };
}

function sendJson(response: ServerResponse, status: number, doc: unknown, headers: Record<string, string> = {}): void {
  const body = JSON.stringify(doc);
  response.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body), ...headers });
  response.end(body);
}

function sendError(response: ServerResponse, status: number, message: string, headers: Record<string, string> = {}): void {
  const body = JSON.stringify({ error: { message, type: "proxy_error" } });
  response.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body), ...headers });
  response.end(body);
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > MAX_BODY_BYTES) throw new Error("request body too large");
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function startResponsesProxy(options: ResponsesProxyOptions): Promise<ResponsesProxy> {
  if (!options.expectedToken) {
    throw new Error("responses proxy requires expectedToken; an unauthenticated billed relay is never started.");
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  let samplingRejected = false;
  let requestsUsed = 0;
  let tokensUsed = 0;
  const server = createServer((request, response) => {
    void handle(request, response).catch(() => {
      if (!response.headersSent) sendError(response, 500, "Responses proxy failed.");
    });
  });

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    // Manual parse, no regex: a pattern over the client header is a scan risk.
    const authorization = request.headers.authorization ?? "";
    const presented = authorization.toLowerCase().startsWith("bearer ")
      ? authorization.slice("bearer ".length).trim()
      : undefined;
    if (presented !== options.expectedToken) {
      sendError(response, 401, "Unauthorized.");
      return;
    }
    const host = request.headers.host ?? "";
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) {
      sendError(response, 403, "Forbidden host.");
      return;
    }
    // A client abort (stop button, plugin timeout) cancels the billed call.
    // Attached before the body is read; response close fires on disconnect.
    const controller = new AbortController();
    const onClose = () => {
      if (!response.writableEnded) controller.abort();
    };
    // Response close only: request close fires when the body is fully read.
    response.on("close", onClose);
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (request.method === "GET" && url.pathname.endsWith("/models")) {
      sendJson(response, 200, {
        object: "list",
        data: [
          {
            id: options.model,
            object: "model",
            created: 0,
            owned_by: "responses-proxy",
            context_length: options.contextLength ?? 128_000,
          },
        ],
      });
      return;
    }
    if (request.method !== "POST" || !url.pathname.endsWith("/chat/completions")) {
      sendError(response, 404, "Not found.");
      return;
    }
    if (!(request.headers["content-type"] ?? "").includes("application/json")) {
      sendError(response, 415, "Content-Type must be application/json.");
      return;
    }
    let completions: Record<string, unknown>;
    try {
      completions = completionsToResponses(JSON.parse(await readBody(request)) as unknown, options.model);
    } catch (error) {
      sendError(response, 400, error instanceof Error ? error.message : "Bad request body.");
      return;
    }
    // The configured model wins: a caller cannot spend the key on another model.
    completions["model"] = options.model;
    if (samplingRejected) {
      delete completions["temperature"];
      delete completions["top_p"];
    }
    if (options.effortOverride) {
      completions["reasoning"] = { effort: options.effortOverride };
    }
    if (
      (options.maxRequests !== undefined && requestsUsed >= options.maxRequests) ||
      (options.maxTokens !== undefined && tokensUsed >= options.maxTokens)
    ) {
      sendError(response, 429, "Proxy budget exceeded.");
      return;
    }

    // One logical deadline for the whole sampling-retry chain.
    const deadlineSignal = AbortSignal.timeout(UPSTREAM_TIMEOUT_MS);
    const sendUpstream = async (payload: Record<string, unknown>): Promise<Response> => {
      requestsUsed += 1;
      return fetchImpl(options.upstreamUrl, {
        method: "POST",
        headers: { authorization: `Bearer ${options.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.any([deadlineSignal, controller.signal]),
      });
    };

    let upstream: Response;
    let text: string;
    let samplingDropped = false;
    try {
      upstream = await sendUpstream(completions);
      text = await upstream.text();
      const hadSampling = "temperature" in completions || "top_p" in completions;
      if (upstream.status === 400 && hadSampling && /temperature|top_p/i.test(text)) {
        // Strict vendors reject sampling fields: retry once without them and
        // remember the rejection for every later request on this proxy.
        samplingRejected = true;
        samplingDropped = true;
        const withoutSampling = { ...completions };
        delete withoutSampling["temperature"];
        delete withoutSampling["top_p"];
        upstream = await sendUpstream(withoutSampling);
        text = await upstream.text();
      }
    } catch {
      if (!response.writableEnded) sendError(response, 502, "Upstream request failed.");
      return;
    }
    if (response.writableEnded) return;
    if (!upstream.ok) {
      const retryAfter = upstream.headers.get("retry-after");
      let code: string | number | undefined;
      let param: string | undefined;
      try {
        const err = (JSON.parse(text) as { error?: { code?: unknown; param?: unknown } }).error;
        if (typeof err?.code === "string" || typeof err?.code === "number") code = err.code;
        if (typeof err?.param === "string") param = err.param;
      } catch {
        // Non-JSON upstream error: status only.
      }
      const body = JSON.stringify({
        error: {
          message: `Upstream error (${upstream.status}).`,
          type: "proxy_error",
          ...(code !== undefined ? { code } : {}),
          ...(param ? { param } : {}),
        },
      });
      response.writeHead(upstream.status, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(body),
        ...(retryAfter ? { "retry-after": retryAfter } : {}),
      });
      response.end(body);
      return;
    }
    try {
      const doc = JSON.parse(text) as unknown;
      const mapped = responsesToCompletions(doc, options.model);
      const usage = (mapped["usage"] ?? {}) as { total_tokens?: unknown };
      if (typeof usage.total_tokens === "number") tokensUsed += usage.total_tokens;
      sendJson(
        response,
        200,
        mapped,
        samplingDropped || options.effortOverride
          ? {
              ...(samplingDropped ? { "x-proxy-sampling": "dropped" } : {}),
              ...(options.effortOverride ? { "x-proxy-effort": options.effortOverride } : {}),
            }
          : {},
      );
    } catch {
      sendError(response, 502, "Upstream answer was not a usable Responses body.");
    }
  }

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      const { port } = server.address() as AddressInfo;
      let closing: Promise<void> | undefined;
      resolve({
        url: `http://127.0.0.1:${port}/v1`,
        port,
        close: () => {
          closing ??= new Promise<void>((done) => {
            server.close(() => done());
            server.closeAllConnections();
          });
          return closing;
        },
      });
    });
  });
}
