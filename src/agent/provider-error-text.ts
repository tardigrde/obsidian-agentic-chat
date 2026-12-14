import type { ClassifiedError } from "./error-classifier";

const MAX_PROVIDER_ERROR_CHARS = 1_000;

/**
 * A provider error as the chat shows and stores it: the status prefix stays
 * (the classifier reads it), an HTML error page goes, and the rest is capped.
 */
export function shortProviderError(message: string): string {
  const page = message.search(/<!doctype\b|<html\b/i);
  const text = page < 0 ? message : `${message.slice(0, page).trimEnd()} (the server sent an HTML page)`;
  return text.length > MAX_PROVIDER_ERROR_CHARS ? `${text.slice(0, MAX_PROVIDER_ERROR_CHARS)}…` : text;
}

export function shortenEventError(event: unknown): void {
  const error = (event as { error?: { errorMessage?: unknown } } | null)?.error;
  if (typeof error?.errorMessage === "string") error.errorMessage = shortProviderError(error.errorMessage);
}

export function retryReason(classified: ClassifiedError): string {
  // A leading status only: a number inside the text ("after 500 ms") is not one.
  const status = classified.status ?? Number(/^\s*([45]\d{2})\b/.exec(classified.message)?.[1]);
  if (status === 429) return "Rate limited (429)";
  if (status >= 500) return `Server error (${status})`;
  if (status >= 400) return `Request failed (${status})`;
  return /timed out|timeout/i.test(classified.message) ? "No answer in time" : "Network error";
}
