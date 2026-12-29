import type { ClassifierContext, ClassifierModel, ClassifierResult } from "@earendil-works/pi-ai";
import { isRecord } from "../utils/records";
import type { AutoClassification, AutoClassifier } from "./auto-judge";
import { AUTO_MODEL_ID, AUTO_QUESTIONS, type AutoState } from "./auto-mode";

export const AUTO_REQUEST_TIMEOUT_MS = 2_000;

/** Merge `zdr: true` into any existing `provider` routing object on the classifier payload. */
export function withZdrPayload(payload: unknown): Record<string, unknown> {
  const body = isRecord(payload) ? payload : {};
  const provider = isRecord(body.provider) ? body.provider : {};
  return { ...body, provider: { ...provider, zdr: true } };
}

/** From the `pi-ai` catalog (a test compares them). Written out, so the eval script needs nothing from Obsidian. */
export const AUTO_MODEL: ClassifierModel<"typesafe-system-one"> = {
  type: "classifier",
  id: AUTO_MODEL_ID,
  name: "TypeSafe: Jev 1.16",
  api: "typesafe-system-one",
  provider: "openrouter",
  baseUrl: "https://openrouter.ai/api/v1",
  input: ["text"],
  cost: { input: 0.021, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 262_144,
};

export interface AutoRequestOptions {
  apiKey: string;
  signal?: AbortSignal;
  /** Set when a proxy carries the model requests. */
  fetch?: typeof fetch;
  headers?: Record<string, string | null>;
  timeoutMs?: number;
  /** Only the evals ask another model. */
  model?: string;
}

/** Bind OpenRouter credentials, headers, proxy, and ZDR into an `AutoClassifier`. */
export function createOpenRouterAutoClassifier(options: Omit<AutoRequestOptions, "signal">): AutoClassifier {
  return (state, signal) => askAutoModel(state, { ...options, ...(signal ? { signal } : {}) });
}

/** One request to the decision model, always with zero data retention. Never throws. */
export async function askAutoModel(state: AutoState, options: AutoRequestOptions): Promise<AutoClassification> {
  const context: ClassifierContext = { state, questions: AUTO_QUESTIONS };
  // One signal for Stop and the timeout: `AbortSignal.any`, which `timeoutMs` uses, is missing on older phones.
  const timeoutMs = options.timeoutMs ?? AUTO_REQUEST_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;
  const timer = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const stop = (): void => controller.abort();
  options.signal?.addEventListener("abort", stop, { once: true });
  if (options.signal?.aborted) stop();
  let result: ClassifierResult;
  try {
    // Loaded on the first check. The eval script also needs it this way: the module has no `require` entry.
    const { classify } = await import("@earendil-works/pi-ai/api/typesafe-system-one");
    result = await classify({ ...AUTO_MODEL, ...(options.model ? { id: options.model } : {}) }, context, {
      apiKey: options.apiKey,
      signal: controller.signal,
      maxRetries: 0,
      onPayload: withZdrPayload,
      headers: { "User-Agent": null, ...options.headers },
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  } finally {
    window.clearTimeout(timer);
    options.signal?.removeEventListener("abort", stop);
  }
  const costUsd = result.usage?.cost.total ?? 0;
  if (result.stopReason !== "stop") return { costUsd, error: timedOut ? `No answer within ${timeoutMs} ms.` : (result.errorMessage ?? result.stopReason) };
  const answers = Object.fromEntries(Object.entries(result.answers).flatMap(([id, answer]) => (answer.type === "bool" ? [[id, answer.probability]] : [])));
  return { answers, costUsd };
}
