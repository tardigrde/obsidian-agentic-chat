import type http from "node:http";

export const DEFAULT_UPSTREAM: string;
export const ALLOWED_PATHS: Set<string>;
export function createKeyProxy(options: {
  key: string;
  token: string;
  upstream?: string;
  fetchImpl?: typeof fetch;
}): http.Server;
