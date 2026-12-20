import type { StoredProxySettings } from "../network/proxy";
import { validateHttpEndpoint } from "../settings-validation";

export const OBSERVABILITY_LANGFUSE_PUBLIC_KEY_SECRET_ID = "agentic-chat-langfuse-public-key";
export const OBSERVABILITY_LANGFUSE_SECRET_KEY_SECRET_ID = "agentic-chat-langfuse-secret-key";
export const OBSERVABILITY_AUTH_HEADER_VALUE_SECRET_ID = "agentic-chat-observability-auth-header-value";

export type ObservabilityBackend = "langfuse" | "otlp";
export type ObservabilityPayloadMode = "metadata" | "redacted-previews" | "full-content";

export interface ObservabilitySettings extends StoredProxySettings {
  /** Opt-in telemetry export. Off by default; no endpoint is built in. */
  enabled: boolean;
  /** Langfuse is a convenience preset over OTLP/HTTP JSON. */
  backend: ObservabilityBackend;
  /** Langfuse base URL or generic OTLP /v1/traces endpoint, depending on backend. */
  endpoint: string;
  /** Secret id for `user:pass@` typed into the observability endpoint. */
  endpointCredentialsSecretId: string;
  /** Runtime-only credentials moved out of the endpoint URL. */
  endpointCredentials: string;
  /** 0-100 percentage of turns to export. */
  sampleRate: number;
  /** How much prompt/response text may leave the vault. */
  payloadMode: ObservabilityPayloadMode;
  /** Secret id in Obsidian secretStorage. */
  langfusePublicKeySecretId: string;
  /**
   * Runtime-only in-memory secret cache, hydrated from Obsidian secretStorage
   * through {@link langfusePublicKeySecretId}. Never persisted.
   */
  langfusePublicKey: string;
  /** Secret id in Obsidian secretStorage. */
  langfuseSecretKeySecretId: string;
  /**
   * Runtime-only in-memory secret cache, hydrated from Obsidian secretStorage
   * through {@link langfuseSecretKeySecretId}. Never persisted.
   */
  langfuseSecretKey: string;
  /** Optional generic OTLP auth header name, e.g. Authorization. */
  authHeaderName: string;
  /** Secret id in Obsidian secretStorage. */
  authHeaderValueSecretId: string;
  /**
   * Runtime-only in-memory secret cache, hydrated from Obsidian secretStorage
   * through {@link authHeaderValueSecretId}. Never persisted.
   */
  authHeaderValue: string;
}

/** The export backends; the settings schema heals an unknown value to the first. */
export const OBSERVABILITY_BACKENDS: readonly ObservabilityBackend[] = ["langfuse", "otlp"];
/** How much text may leave the vault; the settings schema heals an unknown value to metadata. */
export const OBSERVABILITY_PAYLOAD_MODES: readonly ObservabilityPayloadMode[] = ["metadata", "redacted-previews", "full-content"];

export function normalizeLangfuseOtlpTraceEndpoint(baseUrl: string): string {
  const normalized = normalizeObservabilityEndpoint(baseUrl);
  if (!normalized) return "";
  if (normalized.endsWith("/api/public/otel/v1/traces")) return normalized;
  if (normalized.endsWith("/api/public/otel")) return `${normalized}/v1/traces`;
  return `${normalized}/api/public/otel/v1/traces`;
}

/** The canonical endpoint: an http(s) URL without trailing slashes, or "" when it is not one. */
export function normalizeObservabilityEndpoint(value: string): string {
  const raw = value.trim();
  if (!raw || !validateHttpEndpoint(raw).ok) return "";
  return new URL(raw).toString().replace(/\/+$/, "");
}
