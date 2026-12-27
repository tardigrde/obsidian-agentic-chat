/**
 * Minimal OpenAI-compatible chat client for the chaos explorer and miner.
 *
 * It runs in Node (the WDIO worker or the runner), never in Obsidian. It asks
 * OpenRouter for real usage and cost, retries transient failures, and never
 * logs the key.
 */

import { opencodeComplete } from "./opencode-run";

export type ChatMessage = { role: "system" | "user" | "assistant"; content: string };

export type ChatUsage = { promptTokens: number; completionTokens: number; totalTokens: number; cost: number };

export type ChatReply = {
  text: string;
  usage: ChatUsage;
  model: string;
  /** The provider's finish_reason, for example "stop" or "length" (cut off). */
  finishReason?: string;
};

export type ChatRequest = {
  baseUrl: string;
  apiKey: string;
  model: string;
  messages: ChatMessage[];
  /** http backend only (default 1200). The opencode backend rejects it (#426 item 22). */
  maxTokens?: number;
  /** http backend only (default 0.7). The opencode backend rejects it (#426 item 22). */
  temperature?: number;
  timeoutMs?: number;
  json?: boolean;
  /**
   * OpenRouter only. `false` asks for an answer without reasoning tokens:
   * several times faster. A string asks for that effort. Unset: the model's default.
   */
  thinking?: false | "low" | "medium" | "high";
  /** Extra headers, for example OpenCode Go's user agent and session id. No secrets. */
  headers?: Record<string, string>;
  /** `opencode` runs the local CLI. It ignores baseUrl, apiKey, and headers. */
  backend?: "http" | "opencode";
};

const RETRY_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504]);

function toNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function parseChatResponse(body: unknown, fallbackModel: string): ChatReply {
  const record = (body ?? {}) as {
    model?: string;
    choices?: Array<{ message?: { content?: unknown; reasoning?: unknown }; finish_reason?: unknown }>;
    usage?: { prompt_tokens?: unknown; completion_tokens?: unknown; total_tokens?: unknown; cost?: unknown };
    /** OpenCode Go reports how much the request counted against the plan. */
    opencode?: { allowance?: unknown };
    error?: { message?: string };
  };
  if (record.error?.message) throw new Error(`model error: ${record.error.message}`);
  const content = record.choices?.[0]?.message?.content;
  const text = typeof content === "string" ? content : Array.isArray(content) ? content.map(String).join("") : "";
  const promptTokens = toNumber(record.usage?.prompt_tokens);
  const completionTokens = toNumber(record.usage?.completion_tokens);
  const finishReason = record.choices?.[0]?.finish_reason;
  return {
    text,
    model: record.model ?? fallbackModel,
    ...(typeof finishReason === "string" ? { finishReason } : {}),
    usage: {
      promptTokens,
      completionTokens,
      totalTokens: toNumber(record.usage?.total_tokens) || promptTokens + completionTokens,
      cost: toNumber(record.usage?.cost) || toNumber(record.opencode?.allowance),
    },
  };
}

export async function chatComplete(request: ChatRequest, attempts = 3): Promise<ChatReply> {
  if (request.backend === "opencode") return opencodeComplete(request);
  const url = `${request.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const payload: Record<string, unknown> = {
    model: request.model,
    messages: request.messages,
    max_tokens: request.maxTokens ?? 1_200,
    temperature: request.temperature ?? 0.7,
    usage: { include: true },
  };
  // Both fields are OpenRouter's own; another gateway may refuse them.
  if (url.startsWith("https://openrouter.ai/")) {
    if (request.thinking !== undefined) payload.reasoning = request.thinking === false ? { enabled: false } : { effort: request.thinking };
    // The default is the cheapest host. A run waits for every reply, so take the fastest.
    payload.provider = { sort: "throughput" };
  }
  if (request.json) payload.response_format = { type: "json_object" };

  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          ...request.headers,
          "content-type": "application/json",
          authorization: `Bearer ${request.apiKey}`,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(request.timeoutMs ?? 120_000),
      });
      if (!response.ok) {
        const detail = (await response.text().catch(() => "")).slice(0, 300);
        const error = new Error(`HTTP ${response.status}: ${detail}`);
        // A 401, 402, or 404 does not heal on retry; fail at once.
        if (!RETRY_STATUS.has(response.status)) throw Object.assign(error, { fatal: true });
        lastError = error;
      } else {
        return parseChatResponse(await response.json(), request.model);
      }
    } catch (error) {
      if ((error as { fatal?: boolean }).fatal) throw error;
      lastError = error;
    }
    if (attempt === attempts) break;
    await new Promise((resolve) => setTimeout(resolve, 1_500 * attempt));
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}
