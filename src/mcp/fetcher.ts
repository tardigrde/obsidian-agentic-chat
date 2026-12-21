import { Platform } from "obsidian";
import type { WebBinaryFetcher, WebBinaryResponse, WebFetcher, WebHttpRequest, WebHttpResponse } from "../tools/web-fetch";
import { optionalNodeRequire } from "../platform/node-runtime";
import { createObsidianBinaryFetcher, createObsidianFetcher } from "../tools/web-fetch";
import type { ProxySettings } from "../network/proxy";
import { urlWithUserinfo } from "../utils/url";
import { canonicalHost } from "../utils/host-policy";
import { trimTrailingChar } from "../utils/url";
import { assertValidHttpHeaderName, assertValidHttpHeaderValue } from "./http-headers";
import { errorMessage } from "../utils/errors";
import { decodeUserinfoPart } from "../utils/async";
// H3: MCP transient retries (429/5xx + Retry-After, 500ms→8s+jitter) are owned by
// `src/mcp/client.ts` (post/getSseAfter) to avoid double multiplication with a
// fetcher-level loop. This module stays retry-free; the client is the single owner
// for `tools/call` replay-safe retries. See `src/agent/error-classifier.ts`.

const DEFAULT_HTTPS_PORT = 443;
const DEFAULT_HTTP_PORT = 80;

export type ProxyFetchSettings = ProxySettings;

export function createMcpFetcher(settings: ProxyFetchSettings, fallback: WebFetcher = createObsidianFetcher()): WebFetcher {
  return createProxiedFetcher(settings, fallback);
}

export function createProxiedFetcher(
  settings: ProxyFetchSettings,
  fallback: WebFetcher = createObsidianFetcher(),
): WebFetcher {
  const proxyUrl = urlWithUserinfo(settings.proxyUrl, settings.proxyCredentials);
  if (Platform.isMobileApp || !proxyUrl) return fallback;
  return async (request, signal) => {
    if (!shouldProxyRequest(request.url, proxyUrl, settings.noProxy)) return fallback(request, signal);
    return fetchViaHttpProxyText(request, proxyUrl, signal);
  };
}

/** Binary companion of {@link createProxiedFetcher}: download_file goes through the same proxy. */
export function createProxiedBinaryFetcher(
  settings: ProxyFetchSettings,
  fallback: WebBinaryFetcher = createObsidianBinaryFetcher(),
): WebBinaryFetcher {
  const proxyUrl = urlWithUserinfo(settings.proxyUrl, settings.proxyCredentials);
  if (Platform.isMobileApp || !proxyUrl) return fallback;
  return async (request, signal) => {
    if (!shouldProxyRequest(request.url, proxyUrl, settings.noProxy)) return fallback(request, signal);
    return fetchViaHttpProxyBinary(request, proxyUrl, signal);
  };
}

export function createDynamicProxiedBinaryFetcher(
  getSettings: () => ProxyFetchSettings,
  fallback: WebBinaryFetcher = createObsidianBinaryFetcher(),
): WebBinaryFetcher {
  return async (request, signal) => createProxiedBinaryFetcher(getSettings(), fallback)(request, signal);
}

export function createDynamicProxiedFetcher(
  getSettings: () => ProxyFetchSettings,
  fallback: WebFetcher = createObsidianFetcher(),
): WebFetcher {
  return async (request, signal) => createProxiedFetcher(getSettings(), fallback)(request, signal);
}

export { createFetchFromWebFetcher } from "./fetch-adapter";

export function shouldProxyMcpRequest(requestUrl: string, proxyUrl: string, noProxy: string): boolean {
  let parsed: URL;
  let proxy: URL;
  try {
    parsed = new URL(requestUrl);
    proxy = new URL(proxyUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" || proxy.protocol !== "http:") return false;
  return !matchesNoProxy(parsed, noProxy);
}

/** Every http(s) request a configured proxy carries (plain HTTP uses absolute-form proxy requests). */
export function shouldProxyRequest(requestUrl: string, proxyUrl: string, noProxy: string): boolean {
  let parsed: URL;
  let proxy: URL;
  try {
    parsed = new URL(requestUrl);
    proxy = new URL(proxyUrl);
  } catch {
    return false;
  }
  if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || proxy.protocol !== "http:") return false;
  return !matchesNoProxy(parsed, noProxy);
}

interface ProxyRawResponse {
  status: number;
  bytes: Buffer;
  headers: Record<string, string>;
}

async function fetchViaHttpProxyRaw(
  request: WebHttpRequest,
  proxyUrl: string,
  signal?: AbortSignal,
): Promise<ProxyRawResponse> {
  let target: URL;
  let proxy: URL;
  try {
    target = new URL(request.url);
    proxy = new URL(proxyUrl);
  } catch (error) {
    throw new Error(errorMessage(error), { cause: error });
  }
  const requireFn = optionalNodeRequire();
  if (!requireFn) {
    throw new Error("Proxy support requires Obsidian desktop with Node networking available.");
  }
  let net: Partial<NodeNetModule>;
  let tls: Partial<NodeTlsModule> | undefined;
  try {
    net = requireFn("net") as Partial<NodeNetModule>;
    if (target.protocol === "https:") tls = requireFn("tls") as Partial<NodeTlsModule>;
  } catch {
    throw new Error("Plugin proxy support requires Obsidian desktop with Node networking available.");
  }
  if (typeof net.connect !== "function" || (target.protocol === "https:" && typeof tls?.connect !== "function")) {
    throw new Error("Plugin proxy support could not load Node net/tls modules.");
  }

  const proxySocket = net.connect(proxyPort(proxy), proxy.hostname);
  try {
    await waitForConnect(proxySocket, signal);
    if (target.protocol === "https:") {
      await establishProxyTunnel(proxySocket, target, proxy, signal);
      const secureSocket = tls!.connect!({
        socket: proxySocket,
        servername: target.hostname,
      });
      await waitForConnect(secureSocket, signal);
      return parseRawHttpResponseBytes(await writeHttpsRequest(secureSocket, target, request, signal));
    }
    return parseRawHttpResponseBytes(await writeHttpProxyRequest(proxySocket, target, proxy, request, signal));
  } catch (error) {
    destroySocket(proxySocket);
    throw error;
  }
}

async function fetchViaHttpProxyText(
  request: WebHttpRequest,
  proxyUrl: string,
  signal?: AbortSignal,
): Promise<WebHttpResponse> {
  try {
    const response = await fetchViaHttpProxyRaw(request, proxyUrl, signal);
    return { status: response.status, text: response.bytes.toString("utf8"), headers: response.headers };
  } catch (error) {
    return { status: 0, text: `Proxy request failed: ${errorMessage(error)}`, headers: {} };
  }
}

async function fetchViaHttpProxyBinary(
  request: WebHttpRequest,
  proxyUrl: string,
  signal?: AbortSignal,
): Promise<WebBinaryResponse> {
  try {
    const response = await fetchViaHttpProxyRaw(request, proxyUrl, signal);
    const bytes = response.bytes.buffer.slice(
      response.bytes.byteOffset,
      response.bytes.byteOffset + response.bytes.byteLength,
    ) as ArrayBuffer;
    return { status: response.status, bytes, headers: response.headers };
  } catch (error) {
    return { status: 0, bytes: new ArrayBuffer(0), headers: {}, errorText: `Proxy request failed: ${errorMessage(error)}` };
  }
}

function writeHttpProxyRequest(
  socket: NodeSocket,
  target: URL,
  proxy: URL,
  request: WebHttpRequest,
  signal?: AbortSignal,
): Promise<Buffer> {
  if (signal?.aborted) return Promise.reject(new Error("Aborted."));
  const body = request.body ?? "";
  const method = request.method ?? "GET";
  const absolute = `${target.protocol}//${target.host}${target.pathname || "/"}${target.search}`;
  const headers = new Map<string, string>();
  headers.set("host", target.host);
  headers.set("connection", "close");
  for (const [key, value] of Object.entries(request.headers ?? {})) {
    if (key.toLowerCase() === "host" || key.toLowerCase() === "connection" || key.toLowerCase() === "proxy-authorization") continue;
    headers.set(assertValidHttpHeaderName(key).toLowerCase(), assertValidHttpHeaderValue(value));
  }
  const authorization = proxyAuthorization(proxy);
  if (authorization) headers.set("proxy-authorization", authorization);
  if (body) headers.set("content-length", String(Buffer.byteLength(body)));
  const headerLines = [...headers.entries()].map(([key, value]) => `${headerName(key)}: ${value}`);
  socket.write(`${method} ${absolute} HTTP/1.1\r\n${headerLines.join("\r\n")}\r\n\r\n${body}`);
  return readUntilEnd(socket, signal);
}

function waitForConnect(socket: NodeSocket, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error("Aborted."));
  return new Promise<void>((resolve, reject) => {
    const cleanup = (): void => {
      socket.off?.("connect", onConnect);
      socket.off?.("secureConnect", onSecureConnect);
      socket.off?.("error", onError);
      signal?.removeEventListener("abort", onAbort);
    };
    const onConnect = (): void => {
      cleanup();
      resolve();
    };
    const onSecureConnect = (): void => {
      cleanup();
      resolve();
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    const onAbort = (): void => {
      cleanup();
      destroySocket(socket);
      reject(new Error("Aborted."));
    };
    socket.once?.("connect", onConnect);
    socket.once?.("secureConnect", onSecureConnect);
    socket.once?.("error", onError);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function establishProxyTunnel(
  socket: NodeSocket,
  target: URL,
  proxy: URL,
  signal?: AbortSignal,
): Promise<void> {
  const targetPort = target.port || String(DEFAULT_HTTPS_PORT);
  const headers = [
    `CONNECT ${target.hostname}:${targetPort} HTTP/1.1`,
    `Host: ${target.hostname}:${targetPort}`,
    "Proxy-Connection: keep-alive",
  ];
  const authorization = proxyAuthorization(proxy);
  if (authorization) headers.push(`Proxy-Authorization: ${authorization}`);
  socket.write(`${headers.join("\r\n")}\r\n\r\n`);
  const response = await readUntilHeaders(socket, signal);
  const status = /^HTTP\/\S+\s+(\d+)/i.exec(response)?.[1];
  if (status !== "200") {
    const statusText = status ? `HTTP ${status}` : "invalid response";
    throw new Error(`proxy CONNECT failed (${statusText}).`);
  }
}

function writeHttpsRequest(
  socket: NodeSocket,
  target: URL,
  request: WebHttpRequest,
  signal?: AbortSignal,
): Promise<Buffer> {
  if (signal?.aborted) return Promise.reject(new Error("Aborted."));
  const body = request.body ?? "";
  const method = request.method ?? "GET";
  const path = `${target.pathname || "/"}${target.search}`;
  const headers = new Map<string, string>();
  headers.set("host", target.host);
  headers.set("connection", "close");
  for (const [key, value] of Object.entries(request.headers ?? {})) {
    if (key.toLowerCase() === "host" || key.toLowerCase() === "connection") continue;
    headers.set(assertValidHttpHeaderName(key).toLowerCase(), assertValidHttpHeaderValue(value));
  }
  if (body) headers.set("content-length", String(Buffer.byteLength(body)));
  const headerLines = [...headers.entries()].map(([key, value]) => `${headerName(key)}: ${value}`);
  socket.write(`${method} ${path} HTTP/1.1\r\n${headerLines.join("\r\n")}\r\n\r\n${body}`);
  return readUntilEnd(socket, signal);
}

function readUntilHeaders(socket: NodeSocket, signal?: AbortSignal): Promise<string> {
  return readFromSocket(socket, (text) => text.includes("\r\n\r\n"), signal);
}

function readUntilEnd(socket: NodeSocket, signal?: AbortSignal): Promise<Buffer> {
  return readBufferFromSocket(socket, signal);
}

/**
 * Accumulate socket data into buffers, wiring up the shared end/error/abort
 * lifecycle. `onData` may signal an early resolution (used to stop as soon as a
 * full response is buffered); otherwise the collected chunks are `finalize`d on
 * the `end` event.
 */
function collectFromSocket<T>(
  socket: NodeSocket,
  signal: AbortSignal | undefined,
  finalize: (chunks: Buffer[]) => T,
  onData?: (chunks: Buffer[]) => { value: T } | undefined,
): Promise<T> {
  if (signal?.aborted) return Promise.reject(new Error("Aborted."));
  return new Promise<T>((resolve, reject) => {
    const chunks: Buffer[] = [];
    const cleanup = (): void => {
      socket.off?.("data", onDataEvent);
      socket.off?.("end", onEnd);
      socket.off?.("error", onError);
      signal?.removeEventListener("abort", onAbort);
    };
    const onDataEvent = (chunk: Buffer | string): void => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const early = onData?.(chunks);
      if (early) {
        cleanup();
        resolve(early.value);
      }
    };
    const onEnd = (): void => {
      cleanup();
      resolve(finalize(chunks));
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    const onAbort = (): void => {
      cleanup();
      destroySocket(socket);
      reject(new Error("Aborted."));
    };
    socket.on?.("data", onDataEvent);
    socket.once?.("end", onEnd);
    socket.once?.("error", onError);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function readFromSocket(
  socket: NodeSocket,
  done: (text: string) => boolean,
  signal?: AbortSignal,
  waitForEnd = false,
): Promise<string> {
  const currentText = (chunks: Buffer[]): string => Buffer.concat(chunks).toString("utf8");
  return collectFromSocket(
    socket,
    signal,
    currentText,
    waitForEnd
      ? undefined
      : (chunks) => {
          const text = currentText(chunks);
          return done(text) ? { value: text } : undefined;
        },
  );
}

function readBufferFromSocket(socket: NodeSocket, signal?: AbortSignal): Promise<Buffer> {
  return collectFromSocket(socket, signal, (chunks) => Buffer.concat(chunks));
}

export function parseRawHttpResponse(raw: Buffer): WebHttpResponse {
  const response = parseRawHttpResponseBytes(raw);
  return { status: response.status, text: response.bytes.toString("utf8"), headers: response.headers };
}

function parseRawHttpResponseBytes(raw: Buffer): ProxyRawResponse {
  const separator = raw.indexOf("\r\n\r\n");
  if (separator < 0) throw new Error("proxy response did not include HTTP headers.");
  const headerText = raw.subarray(0, separator).toString("latin1");
  const body = raw.subarray(separator + 4);
  const lines = headerText.split("\r\n");
  const status = Number.parseInt(/^HTTP\/\S+\s+(\d+)/i.exec(lines[0] ?? "")?.[1] ?? "0", 10);
  const headers: Record<string, string> = {};
  for (const line of lines.slice(1)) {
    const index = line.indexOf(":");
    if (index <= 0) continue;
    headers[line.slice(0, index).trim().toLowerCase()] = line.slice(index + 1).trim();
  }
  const bytes = /chunked/i.test(headers["transfer-encoding"] ?? "")
    ? decodeChunkedBody(body)
    : bodyFromContentLength(body, headers["content-length"]);
  return { status, bytes, headers };
}

function decodeChunkedBody(input: Buffer): Buffer {
  let offset = 0;
  const chunks: Buffer[] = [];
  while (offset < input.length) {
    const lineEnd = indexOfCrlf(input, offset);
    if (lineEnd < 0) throw new Error("proxy response ended inside a chunk header.");
    const sizeText = input.subarray(offset, lineEnd).toString("ascii").split(";", 1)[0].trim();
    const size = Number.parseInt(sizeText, 16);
    if (!Number.isFinite(size) || size < 0) throw new Error("proxy response included an invalid chunk size.");
    offset = lineEnd + 2;
    if (size === 0) return Buffer.concat(chunks);
    if (offset + size > input.length) throw new Error("proxy response body ended inside a chunk.");
    chunks.push(input.subarray(offset, offset + size));
    offset += size;
    if (input[offset] === 13 && input[offset + 1] === 10) offset += 2;
  }
  throw new Error("proxy response ended before the terminating chunk.");
}

function bodyFromContentLength(body: Buffer, contentLength: string | undefined): Buffer {
  if (!contentLength) return body;
  const expected = Number.parseInt(contentLength, 10);
  if (!Number.isFinite(expected) || expected < 0) return body;
  if (body.length < expected) {
    throw new Error(`proxy response body ended early (${body.length}/${expected} bytes).`);
  }
  return body.subarray(0, expected);
}

function indexOfCrlf(input: Buffer, start: number): number {
  for (let index = start; index + 1 < input.length; index += 1) {
    if (input[index] === 13 && input[index + 1] === 10) return index;
  }
  return -1;
}

function matchesNoProxy(url: URL, noProxy: string): boolean {
  const host = canonicalHost(url.hostname);
  const defaultPort = url.protocol === "https:" ? DEFAULT_HTTPS_PORT : DEFAULT_HTTP_PORT;
  const port = url.port || String(defaultPort);
  for (const raw of noProxy.split(/[,\s]+/)) {
    const pattern = trimTrailingChar(raw.trim().toLowerCase(), ".");
    if (pattern && noProxyPatternMatches(pattern, host, port)) return true;
  }
  return false;
}

function noProxyPatternMatches(pattern: string, host: string, port: string): boolean {
  const { hostPattern, portPattern } = splitNoProxyPattern(pattern);
  if (portPattern && portPattern !== port) return false;
  const normalized = canonicalHost(hostPattern);
  if (normalized === "*" || normalized === host) return true;
  if (normalized.startsWith(".") && host.endsWith(normalized)) return true;
  return normalized.startsWith("*.") && host.endsWith(normalized.slice(1));
}

/** Split `host:port`, `[ipv6]:port`, or a bare host/IPv6 pattern. */
function splitNoProxyPattern(pattern: string): { hostPattern: string; portPattern?: string } {
  if (pattern.startsWith("[")) {
    const close = pattern.indexOf("]");
    if (close > 0) {
      const rest = pattern.slice(close + 1);
      return rest.startsWith(":") ? { hostPattern: pattern.slice(1, close), portPattern: rest.slice(1) } : { hostPattern: pattern.slice(1, close) };
    }
  }
  const first = pattern.indexOf(":");
  if (first > 0 && first === pattern.lastIndexOf(":")) {
    return { hostPattern: pattern.slice(0, first), portPattern: pattern.slice(first + 1) };
  }
  return { hostPattern: pattern };
}

function proxyPort(proxy: URL): number {
  if (proxy.port) return Number.parseInt(proxy.port, 10);
  return proxy.protocol === "http:" ? DEFAULT_HTTP_PORT : DEFAULT_HTTPS_PORT;
}

function proxyAuthorization(proxy: URL): string {
  if (!proxy.username && !proxy.password) return "";
  const credentials = `${decodeUserinfoPart(proxy.username)}:${decodeUserinfoPart(proxy.password)}`;
  return `Basic ${Buffer.from(credentials).toString("base64")}`;
}

function headerName(key: string): string {
  return key
    .split("-")
    .map((part) => (part ? `${part[0].toUpperCase()}${part.slice(1)}` : part))
    .join("-");
}

function destroySocket(socket: NodeSocket): void {
  socket.destroy?.();
}

interface NodeNetModule {
  connect(port: number, host: string): NodeSocket;
}

interface NodeTlsModule {
  connect(options: { socket: NodeSocket; servername: string }): NodeSocket;
}

interface NodeSocket {
  write(data: string): void;
  destroy?(): void;
  on?(event: "data", callback: (chunk: Buffer | string) => void): void;
  on?(event: "error", callback: (error: Error) => void): void;
  once?(event: "connect" | "secureConnect" | "end", callback: () => void): void;
  once?(event: "error", callback: (error: Error) => void): void;
  off?(event: "connect" | "secureConnect" | "end", callback: () => void): void;
  off?(event: "data", callback: (chunk: Buffer | string) => void): void;
  off?(event: "error", callback: (error: Error) => void): void;
}
