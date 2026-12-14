import type { WebHttpResponse } from "../tools/web-fetch";
import { asRecord } from "../utils/records";

/** Pure JSON-RPC 2.0 and SSE framing. No transport, retry, auth, or server state. */

export interface McpToolDefinition {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

export interface JsonRpcSuccess<T> {
  jsonrpc: "2.0";
  id: number | string | null;
  result: T;
}

export interface JsonRpcFailure {
  jsonrpc: "2.0";
  id: number | string | null;
  error: {
    code?: number;
    message?: string;
    data?: unknown;
  };
}

export type JsonRpcResponse<T> = JsonRpcSuccess<T> | JsonRpcFailure;

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: number;
  method: string;
  params?: Record<string, unknown>;
}

/** A JSON-RPC error answer from the server, on a 2xx or an HTTP-error body. */
export class McpJsonRpcError extends Error {
  constructor(
    readonly method: string,
    readonly code: number | undefined,
    readonly data: unknown,
    message: string,
  ) {
    super(message);
  }
}

/** An SSE body ended without the JSON-RPC result the caller is waiting for. */
export class McpSseResponseIncompleteError extends Error {
  constructor(readonly lastEventId: string | undefined) {
    super("MCP SSE response ended without a matching JSON-RPC result.");
  }
}

/** A body that starts like an SSE stream, whatever its content type says. */
const SSE_FRAMING = /^\s*(event|data|id):/;

/** The JSON-RPC error object in a body, or undefined when the body is not one. */
export function parseJsonRpcErrorBody(text: string): JsonRpcFailure["error"] | undefined {
  // Some servers frame an HTTP error as SSE, like any other answer.
  const bodies = SSE_FRAMING.test(text) ? sseEvents(text).map((event) => event.data) : [text];
  for (const body of bodies) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body || "");
    } catch {
      continue;
    }
    const record = asRecord(parsed);
    if (record.error && typeof record.error === "object") return record.error;
  }
  return undefined;
}

/** The events of an SSE body, with the `data` lines of each joined. */
function sseEvents(text: string): Array<{ id: string | undefined; data: string }> {
  return text.split(/\r?\n\r?\n+/).map((event) => {
    const lines = event.split(/\r?\n/);
    return {
      id: lines.find((line) => line.startsWith("id:"))?.slice(3).trimStart(),
      data: lines
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n")
        .trim(),
    };
  });
}

export function parseJsonRpcResponse<T>(response: WebHttpResponse, id: number): JsonRpcResponse<T> {
  const parsed = parseJsonBodyOrSse(response.text, response.headers["content-type"] ?? "", id);
  const record = asRecord(parsed);
  if (record.error && typeof record.error === "object") return record as unknown as JsonRpcFailure;
  if ("result" in record) return record as unknown as JsonRpcSuccess<T>;
  throw new Error("MCP server returned an invalid JSON-RPC response.");
}

function parseJsonBodyOrSse(text: string, contentType: string, id: number): unknown {
  if (!/text\/event-stream/i.test(contentType) && !SSE_FRAMING.test(text)) {
    return JSON.parse(text || "{}");
  }
  let lastEventId: string | undefined;
  for (const { id: eventId, data } of sseEvents(text)) {
    if (eventId) lastEventId = eventId;
    if (!data) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      // A greeting, heartbeat, or other plain-text line is not a result.
      continue;
    }
    const record = asRecord(parsed);
    if (record.id === id || record.id === String(id)) return parsed;
    // A server that could not read the request id answers its error without one.
    if (record.error && (record.id === null || record.id === undefined)) return parsed;
  }
  throw new McpSseResponseIncompleteError(lastEventId);
}

export function parseTools(value: unknown): McpToolDefinition[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const record = asRecord(item);
    const name = asString(record.name).trim();
    if (!name) return [];
    return [
      {
        name,
        title: asString(record.title),
        description: asString(record.description),
        inputSchema: asSchema(record.inputSchema),
        outputSchema: asSchema(record.outputSchema),
        annotations: asRecord(record.annotations),
      },
    ];
  });
}

function asSchema(value: unknown): Record<string, unknown> | undefined {
  const record = asRecord(value);
  return Object.keys(record).length > 0 ? record : undefined;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}
