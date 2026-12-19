import { joinUrlPath, trimTrailingSlashes } from "./capability-store";

/**
 * The wire format of an OpenAI-compatible gateway (#587): Chat
 * Completions (`POST /chat/completions`, today) or Responses
 * (`POST /responses`). One provider id serves both; the format is an
 * orthogonal choice in settings. This is a 1.x contract: do not rename it.
 */
export type OpenAICompatibleApiFormat = "chat-completions" | "responses";

/** Every OpenAI-compatible API format, in settings order. */
export const OPENAI_COMPATIBLE_API_FORMATS: readonly OpenAICompatibleApiFormat[] = ["chat-completions", "responses"];

export const DEFAULT_OLLAMA_BASE_URL = "http://localhost:11434";
export const DEFAULT_OPENAI_COMPATIBLE_BASE_URL = "http://localhost:3000/api";

function normalizeBaseUrl(value: string, fallback: string): string {
  return trimTrailingSlashes(value.trim() || fallback);
}

/** Ollama's OpenAI-compatible endpoint is `${base}/v1`; strip a pasted trailing /v1 (A10-M19). */
export function normalizeOllamaBaseUrl(value: string, fallback: string): string {
  return normalizeBaseUrl(value, fallback).replace(/\/v1$/i, "");
}

/** The endpoint suffix a path ends with, and the path without it (trailing slashes ignored). */
function endpointSuffix(path: string): { path: string; format?: OpenAICompatibleApiFormat } {
  const trimmed = trimTrailingSlashes(path);
  const lower = trimmed.toLowerCase();
  if (lower.endsWith("/responses")) return { path: trimmed.slice(0, -"/responses".length), format: "responses" };
  if (lower.endsWith("/chat/completions")) return { path: trimmed.slice(0, -"/chat/completions".length), format: "chat-completions" };
  return { path: trimmed };
}

/**
 * The API format a pasted endpoint URL names (#587): a `/responses` suffix
 * is Responses, a `/chat/completions` suffix is Chat Completions, anything else
 * names no format. Case-insensitive; a trailing slash is allowed. Only the URL
 * pathname counts: a query string (`?next=/responses`) names nothing, and a
 * real query on a pasted endpoint (`…/responses?api-version=…`) still counts.
 */
export function apiFormatFromBaseUrl(baseUrl: string): OpenAICompatibleApiFormat | undefined {
  try {
    return endpointSuffix(new URL(baseUrl.trim()).pathname).format;
  } catch {
    return endpointSuffix(baseUrl.trim()).format;
  }
}

/**
 * The API root requests are built on: trailing slashes and a pasted
 * `/chat/completions` (or `/responses`, #587) endpoint are removed — whatever
 * format is selected, the suffix names the root — and a bare server root
 * (OpenWebUI) gets `/api`, except for a Responses gateway, whose bare root is
 * the root (`https://host` must post to `/responses`, not `/api/responses`).
 * A pasted endpoint names its own root, even an empty one
 * (`https://host/chat/completions`): 1.1 sent it as is, so it keeps working.
 * Only the pathname is examined; a query string or hash is preserved. The
 * stored base URL stays as typed; this runs at use time.
 */
export function normalizeOpenAICompatibleApiBaseUrl(baseUrl: string, apiFormat: OpenAICompatibleApiFormat): string {
  const base = normalizeBaseUrl(baseUrl, DEFAULT_OPENAI_COMPATIBLE_BASE_URL);
  try {
    const url = new URL(base);
    const suffix = endpointSuffix(url.pathname);
    if (suffix.format) {
      // Rewrite the pathname in place (never `url.origin`, which would drop
      // any `user:password@` the pasted endpoint carried).
      url.pathname = suffix.path || "/";
      return trimTrailingSlashes(url.toString());
    }
    if (apiFormat !== "responses" && (url.pathname === "" || url.pathname === "/")) {
      url.pathname = "/api";
      return trimTrailingSlashes(url.toString());
    }
    return base;
  } catch {
    // Keep the string rule for relative or otherwise non-URL test doubles.
    const suffix = endpointSuffix(base);
    return suffix.format ? suffix.path : base;
  }
}

export function openAICompatibleModelsUrl(baseUrl: string, apiFormat: OpenAICompatibleApiFormat): string {
  return joinUrlPath(normalizeOpenAICompatibleApiBaseUrl(baseUrl, apiFormat), "/models");
}
