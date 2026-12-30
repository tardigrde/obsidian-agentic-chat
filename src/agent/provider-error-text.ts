import type { ClassifiedError } from "./error-classifier";
import { NO_API_KEY_PLACEHOLDER } from "../constants";
import { REDACTED_VALUE, redactText } from "../privacy/redaction";

const MAX_PROVIDER_ERROR_CHARS = 1_000;
const MIN_SECRET_REDACT_LEN = 4;
/** What a keyless server is sent instead of a key: not secret, and "ollama" is also a common host name. */
const PLACEHOLDER_KEYS = new Set(["ollama", NO_API_KEY_PLACEHOLDER]);

/**
 * A provider error as the chat shows and stores it: the status prefix stays
 * (the classifier reads it), an HTML error page goes, and the rest is capped.
 */
/** Pull the human message out of a provider JSON error body, if there is one. */
function plainProviderMessage(text: string): { prefix: string; message: string } | undefined {
  const start = text.indexOf("{");
  if (start < 0) return undefined;
  const end = text.lastIndexOf("}");
  if (end <= start) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const body = parsed as Record<string, unknown>;
  const error = body.error;
  let message: string | undefined;
  if (typeof body.message === "string") message = body.message;
  else if (typeof error === "string") message = error;
  else if (error && typeof error === "object" && typeof (error as { message?: unknown }).message === "string") {
    message = (error as { message: string }).message;
  }
  if (!message?.trim()) return undefined;
  let prefixEnd = start;
  while (prefixEnd > 0 && /[\s:]/.test(text[prefixEnd - 1] ?? "")) prefixEnd -= 1;
  return { prefix: text.slice(0, prefixEnd), message: message.trim() };
}

export function shortProviderError(message: string, secret?: string): string {
  const page = message.search(/<!doctype\b|<html\b/i);
  let text = message;
  if (page >= 0) text = `${message.slice(0, page).trimEnd()} (the server sent an HTML page)`;
  // Provider JSON like {"error":{"message":"..."}} becomes its plain message
  // (C-failure-paths-7); the status prefix stays so the classifier and user
  // keep the HTTP context.
  const plain = plainProviderMessage(text);
  if (plain) text = plain.prefix ? `${plain.prefix}: ${plain.message}` : plain.message;
  // "error (503): 503 ..." names the status twice.
  let once = redactText(text.replace(/\((\d{3})\): \1(?!\d)/, "($1)"), {
    maxLength: Number.MAX_SAFE_INTEGER,
    redactHighEntropy: true,
  });
  const trimmedSecret = secret?.trim();
  if (trimmedSecret && trimmedSecret.length >= MIN_SECRET_REDACT_LEN && !PLACEHOLDER_KEYS.has(trimmedSecret)) {
    once = once.split(trimmedSecret).join(REDACTED_VALUE);
  }
  return once.length > MAX_PROVIDER_ERROR_CHARS ? `${once.slice(0, MAX_PROVIDER_ERROR_CHARS)}…` : once;
}

/**
 * What the user can do about a provider failure, or undefined when the text is
 * not one (C-failure-paths-7). A status counts only where providers put one:
 * at the start, in parentheses, or after "status" or "HTTP" (PR745-N9).
 */
export function providerErrorHint(message: string): string | undefined {
  const head = message.slice(0, 160);
  // A status counts only where providers put one: start, a parenthesised status, "status 401", "HTTP 503", or "Error 401" (PR745-N9, PR746-N2).
  const patterns = [
    /^\s*(?:error\s+)?([45]\d{2})\b/i,
    /\(([45]\d{2})\)/,
    /\bstatus(?:\s+code)?:?\s*([45]\d{2})\b/i,
    /\bHTTP(?:\/[\d.]+)?\s+([45]\d{2})\b/i,
    /\berror(?:\s+code)?:?\s*([45]\d{2})\b/i,
  ];
  let status: number | undefined;
  for (const pattern of patterns) {
    const match = pattern.exec(head);
    if (match) {
      status = Number(match[1]);
      break;
    }
  }
  if (status === 401 || status === 403) return "Check the API key and the model access in Settings → Models.";
  if (status === 404) return "Check the model name and the base URL in Settings → Models.";
  if (status === 429) return "The provider limits requests or credit. Wait a moment, then retry.";
  if (status !== undefined && status >= 500) return "The provider has a problem. Retry, or try again later.";
  if (/(?:^connection error)|network request failed|ENOTFOUND|ECONNREFUSED/i.test(message)) {
    return "Check the network connection and the base URL in Settings → Models.";
  }
  return undefined;
}

/** Cuts the event's error in place and returns the event. */
export function shortenEventError(event: unknown, secret?: string): unknown {
  const error = (event as { error?: { errorMessage?: unknown } } | null)?.error;
  if (typeof error?.errorMessage === "string") error.errorMessage = shortProviderError(error.errorMessage, secret);
  return event;
}

export function retryReason(classified: ClassifiedError): string {
  // A leading status only: a number inside the text ("after 500 ms") is not one.
  const status = classified.status ?? Number(/^\s*([45]\d{2})\b/.exec(classified.message)?.[1]);
  if (status === 429) return "Rate limited (429)";
  if (status >= 500) return `Server error (${status})`;
  if (status >= 400) return `Request failed (${status})`;
  const text = classified.message;
  if (/rate.?limit/i.test(text)) return "Rate limited";
  if (/overload|high demand|capacity/i.test(text)) return "Server overloaded";
  if (/timed out|timeout/i.test(text)) return "No answer in time";
  return /network|fetch|socket|connection|ECONN|ENOTFOUND/i.test(text) ? "Network error" : "Temporary error";
}
