import { errorMessage } from "../utils/errors";

export type ErrorClass = "transient" | "permanent" | "resource" | "aborted" | "model";

export interface ClassifiedError {
  class: ErrorClass;
  retryable: boolean;
  status?: number;
  retryAfterMs?: number;
  message: string;
  /** The untruncated body behind `message`, for matching (the rejected-field retry), never for display. */
  detail?: string;
}

export const INITIAL_BACKOFF_MS = 500;
export const MAX_BACKOFF_MS = 8000;
export const JITTER_FACTOR = 0.25;

export const MAX_RETRY_AFTER_MS = 60_000;

export function parseRetryAfterMs(value: string | undefined, nowMs = Date.now()): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (/^-?\d+$/.test(trimmed)) {
    const seconds = Number.parseInt(trimmed, 10);
    if (!Number.isFinite(seconds) || seconds < 0) return undefined;
    return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const diff = dateMs - nowMs;
    if (diff <= 0) return 0;
    return Math.min(diff, MAX_RETRY_AFTER_MS);
  }
  return undefined;
}

export function getRetryAfterMsFromHeaders(
  headers: Record<string, string> | undefined,
  nowMs = Date.now(),
): number | undefined {
  if (!headers) return undefined;
  // `retry-after-ms` carries milliseconds directly and wins over `retry-after`.
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== "retry-after-ms") continue;
    const trimmed = String(value).trim();
    if (!/^-?\d+$/.test(trimmed)) continue;
    const ms = Number.parseInt(trimmed, 10);
    const retryAfterMsValue = Number.isFinite(ms) && ms >= 0 ? Math.min(ms, MAX_RETRY_AFTER_MS) : undefined;
    if (retryAfterMsValue !== undefined) return retryAfterMsValue;
  }
  const raw = headers["retry-after"] ?? headers["Retry-After"] ?? headers["RETRY-AFTER"];
  if (raw === undefined) {
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === "retry-after") return parseRetryAfterMs(String(value), nowMs);
    }
    return undefined;
  }
  return parseRetryAfterMs(String(raw), nowMs);
}

export function isAbortedError(error: unknown): boolean {
  if (error instanceof Error) {
    if (error.name === "AbortError") return true;
    const msg = error.message.toLowerCase();
    if (/\babort(ed|ing)?\b/i.test(msg)) return true;
  }
  if (typeof error === "string" && /\babort(ed|ing)?\b/i.test(error)) return true;
  return false;
}

export function isCostCapError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return /spend cap|cost cap|costcap/i.test(msg);
}

function classifyStatus(
  status: number,
  bodyText?: string,
  headers?: Record<string, string>,
  nowMs = Date.now(),
): ClassifiedError {
  const retryAfterMs = getRetryAfterMsFromHeaders(headers, nowMs);
  const message = `HTTP ${status}${bodyText ? `: ${bodyText.slice(0, 500)}` : ""}`;
  const detail = bodyText ? { detail: bodyText } : {};
  if (status === 0) {
    return { class: "transient", retryable: true, status, retryAfterMs, message: bodyText || "network error" };
  }
  if (status === 408 || status === 409 || status === 425 || status === 429) {
    return { class: "transient", retryable: true, status, retryAfterMs, message, ...detail };
  }
  if (status >= 500 && status <= 599) {
    return { class: "transient", retryable: true, status, retryAfterMs, message, ...detail };
  }
  if (status === 400 && bodyText && /server connection error|temporar|timeout|upstream|network/i.test(bodyText)) {
    return { class: "transient", retryable: true, status, retryAfterMs, message, ...detail };
  }
  if (status === 401 || status === 403 || status === 404 || status === 402 || status === 405 || status === 422) {
    return { class: "permanent", retryable: false, status, retryAfterMs, message, ...detail };
  }
  if (status >= 400 && status < 500) {
    return { class: "permanent", retryable: false, status, retryAfterMs, message, ...detail };
  }
  return { class: "permanent", retryable: false, status, retryAfterMs, message, ...detail };
}

export function classifyHttpResponse(
  status: number,
  headers?: Record<string, string>,
  bodyText?: string,
  nowMs = Date.now(),
): ClassifiedError {
  return classifyStatus(status, bodyText, headers, nowMs);
}

export function classifyError(error: unknown, nowMs = Date.now()): ClassifiedError {
  if (isAbortedError(error)) {
    return { class: "aborted", retryable: false, message: errorText(error) };
  }
  if (isCostCapError(error)) {
    return { class: "resource", retryable: false, message: errorText(error) };
  }
  const rawMessage = error instanceof Error ? error.message : typeof error === "string" ? error : String(error);
  if (/content_filter|finish_reason:\s*content_filter/i.test(rawMessage)) {
    return { class: "model", retryable: false, message: rawMessage };
  }

  const explicitStatus = statusFromError(error);
  if (explicitStatus !== undefined) {
    return classifyStatus(explicitStatus, rawMessage, undefined, nowMs);
  }

  const statusClassified = classifyFromStatusText(rawMessage, nowMs);
  return statusClassified ?? classifyFromMessageText(rawMessage);
}

function statusFromError(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const raw = (error as { status?: unknown; statusCode?: unknown }).status ??
    (error as { statusCode?: unknown }).statusCode;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  return undefined;
}

function errorText(error: unknown): string {
  return errorMessage(error);
}

/**
 * Status spellings in provider error text, tried in order. The `API error
 * (NNN):` form is pi-ai's Responses prefix (#587); its colon keeps prose
 * like `(429)` in a message body from classifying as an HTTP status.
 */
const STATUS_TEXT_PATTERNS: readonly RegExp[] = [
  /http\s+(\d{3})/i,
  /status\s+(?:code\s+)?(\d{3})/i,
  /(\d{3})\s+status\s+code/i,
  /API error\s*\(\s*([45]\d{2})\s*\)\s*:/i,
  /^\s*([45]\d{2})\b/,
];

function classifyFromStatusText(rawMessage: string, nowMs: number): ClassifiedError | undefined {
  // The earliest spelling in the text wins, as with one combined regex.
  let best: { index: number; status: number } | undefined;
  for (const pattern of STATUS_TEXT_PATTERNS) {
    const match = pattern.exec(rawMessage);
    if (!match?.[1]) continue;
    const status = Number.parseInt(match[1], 10);
    if (Number.isFinite(status) && (best === undefined || match.index < best.index)) best = { index: match.index, status };
  }
  return best ? classifyStatus(best.status, rawMessage, undefined, nowMs) : undefined;
}

/** The one retry decision for a classified error; engines add only their own streaming guards. */
export function shouldRetryError(classified: ClassifiedError, attempt: number, maxRetries: number): boolean {
  if (!classified.retryable) return false;
  if (
    classified.class === "aborted" ||
    classified.class === "resource" ||
    classified.class === "model" ||
    classified.class === "permanent"
  ) {
    return false;
  }
  return attempt < maxRetries;
}

function classifyFromMessageText(rawMessage: string): ClassifiedError {
  const lower = rawMessage.toLowerCase();
  if (/timed out|timeout/i.test(lower) && !/aborted/i.test(lower)) {
    return { class: "transient", retryable: true, message: rawMessage };
  }
  if (
    /network[_ ]error|network request failed|connection error|fetch failed|econnreset|econnrefused|etimedout|enotfound|eai_again|upstream|temporar|server connection error/i.test(lower) ||
    /stream ended without finish_reason|without a final message|malformed_response/i.test(lower)
  ) {
    return { class: "transient", retryable: true, message: rawMessage };
  }
  // In-band transient failures (an SSE `error` event on a 200 stream carries no HTTP status).
  if (/overloaded|high demand|rate.?limit|server_error|server error|try again|capacity/i.test(lower)) {
    return { class: "transient", retryable: true, message: rawMessage };
  }
  if (/unauthorized|forbidden|not found|invalid api key|authentication/i.test(lower)) {
    return { class: "permanent", retryable: false, message: rawMessage };
  }
  return { class: "permanent", retryable: false, message: rawMessage || "unknown error" };
}

export function backoffDelayMs(attempt: number, retryAfterMs?: number): number {
  const safeAttempt = Number.isFinite(attempt) ? Math.max(0, Math.floor(attempt)) : 0;
  const exponential = Math.min(MAX_BACKOFF_MS, INITIAL_BACKOFF_MS * 2 ** safeAttempt);
  let delay = Math.max(0, Math.min(MAX_BACKOFF_MS, withJitter(exponential)));
  if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs)) {
    const honored = Math.min(MAX_RETRY_AFTER_MS, Math.max(0, retryAfterMs));
    delay = Math.max(delay, honored);
  }
  return Math.round(delay);
}

/** Waits before each retry while the provider is busy: after a short wait the load is still there. */
export const BUSY_RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000, 10_000];

const BUSY_STATUSES: ReadonlySet<number> = new Set([429, 503, 529]);
const BUSY_TEXT = /high demand|overloaded|capacity|rate.?limit/i;
/** A used-up quota comes as a 429 too, but no wait of seconds helps. */
const QUOTA_TEXT = /insufficient_quota|exceeded your current quota|per[- ]day/i;

function isProviderBusy(classified: ClassifiedError): boolean {
  const text = classified.detail ?? classified.message;
  if (!classified.retryable || QUOTA_TEXT.test(text)) return false;
  return (classified.status !== undefined && BUSY_STATUSES.has(classified.status)) || BUSY_TEXT.test(text);
}

/** How a model request waits after this error: how many retries it gets, and the wait before the next one. */
export function modelRetry(classified: ClassifiedError, attempt: number, maxRetries: number): { limit: number; delayMs: number } {
  const { retryAfterMs } = classified;
  if (maxRetries <= 0 || !isProviderBusy(classified)) return { limit: maxRetries, delayMs: backoffDelayMs(attempt, retryAfterMs) };
  const wait = BUSY_RETRY_DELAYS_MS[Math.min(attempt, BUSY_RETRY_DELAYS_MS.length - 1)] ?? 0;
  // The provider knows its own load: its Retry-After replaces our wait, shorter or longer. A zero says nothing: keep our wait.
  const delayMs = retryAfterMs ? Math.min(retryAfterMs, MAX_RETRY_AFTER_MS) : Math.round(withJitter(wait));
  return { limit: BUSY_RETRY_DELAYS_MS.length, delayMs };
}

function withJitter(ms: number): number {
  return ms + ms * JITTER_FACTOR * (secureRandom() * 2 - 1);
}

function secureRandom(): number {
  try {
    const cryptoObj = typeof crypto !== "undefined" ? crypto : undefined;
    if (cryptoObj?.getRandomValues) {
      const array = new Uint32Array(1);
      cryptoObj.getRandomValues(array);
      return array[0] / 0x100000000;
    }
  } catch {
    // crypto unavailable: fall back to Math.random below.
  }
  return Math.random(); // NOSONAR - jitter for backoff, not security-sensitive; crypto is primary
}

export function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error("Aborted."));
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      window.clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(new Error("Aborted."));
    };
    const timer = window.setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** An answer the retry loop can judge: its HTTP status (0 = no answer), headers, and body. */
export interface StatusAnswer {
  status: number;
  headers?: Record<string, string>;
  text?: string;
}

/**
 * The retry loop for a request that returns its status instead of throwing (web
 * search). The retry decision and the Retry-After parse are the shared ones
 * above; the caller picks its waits. A Retry-After header replaces the wait, up
 * to `maxRetryAfterMs`.
 */
export async function retryTransientStatus<T extends StatusAnswer>(
  send: () => Promise<T>,
  options: { delaysMs: readonly number[]; maxRetryAfterMs?: number; signal?: AbortSignal; nonRetryableStatuses?: readonly number[] },
): Promise<T> {
  if (options.signal?.aborted) throw new Error("Aborted.");
  let answer = await send();
  for (const delay of options.delaysMs) {
    const classified = classifyHttpResponse(answer.status, answer.headers, answer.text);
    if (!classified.retryable || options.nonRetryableStatuses?.includes(answer.status)) break;
    const retryAfter = classified.retryAfterMs;
    await sleepWithAbort(retryAfter === undefined ? delay : Math.min(retryAfter, options.maxRetryAfterMs ?? MAX_RETRY_AFTER_MS), options.signal);
    answer = await send();
  }
  return answer;
}
