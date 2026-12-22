import { MAX_MESSAGE_BYTES } from "./limits";

/**
 * The messages between the plugin and a script worker. Pure. Every message
 * from the worker is untrusted input: `parseWorkerMessage` checks it before
 * the runner acts on it.
 */

export interface EngineLimits {
  timeoutMs: number;
  maxOutputBytes: number;
}

/** How a program ended inside the worker. */
export type EngineResult =
  | { ok: true; value: unknown; truncated?: boolean }
  | { ok: false; kind: string; message: string };

export type HostMessage =
  | { type: "run"; source: string; toolNames: string[]; limits: EngineLimits }
  | { type: "reply"; seq: number; ok: true; value: unknown }
  | { type: "reply"; seq: number; ok: false; error: string }
  | { type: "abort" };

export type WorkerMessage =
  | { type: "ready" }
  | { type: "unavailable"; reason: string }
  | { type: "call"; seq: number; tool: string; args: Record<string, unknown> }
  | { type: "done"; result: EngineResult };

/** What the runner knows when a message arrives. */
export interface WorkerMessageExpectation {
  toolNames: ReadonlySet<string>;
  /** The seq the next call must carry. */
  nextSeq: number;
}

export type ParsedWorkerMessage = { ok: true; message: WorkerMessage } | { ok: false; reason: string };

const MAX_REASON_CHARS = 500;

/** The UTF-8 size of a value as JSON, or null when it is not JSON data. */
export function jsonBytes(value: unknown): number | null {
  try {
    const json: unknown = JSON.stringify(value);
    return typeof json === "string" ? new TextEncoder().encode(json).length : null;
  } catch {
    return null;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function fail(reason: string): ParsedWorkerMessage {
  return { ok: false, reason };
}

export function parseWorkerMessage(data: unknown, expect: WorkerMessageExpectation): ParsedWorkerMessage {
  if (!isPlainObject(data)) return fail("a message that is not an object");
  const size = jsonBytes(data);
  if (size === null) return fail("a message that is not plain data");
  if (size > MAX_MESSAGE_BYTES) return fail(`a message of ${size} bytes (the limit is ${MAX_MESSAGE_BYTES})`);
  switch (data.type) {
    case "ready":
      return { ok: true, message: { type: "ready" } };
    case "unavailable":
      return typeof data.reason === "string"
        ? { ok: true, message: { type: "unavailable", reason: data.reason.slice(0, MAX_REASON_CHARS) } }
        : fail("an unavailable message without a reason");
    case "call": {
      if (data.seq !== expect.nextSeq) return fail(`call ${String(data.seq)} out of order (expected ${expect.nextSeq})`);
      if (typeof data.tool !== "string" || !expect.toolNames.has(data.tool)) return fail("a call to a tool the run did not declare");
      if (!isPlainObject(data.args)) return fail("call arguments that are not an object");
      return { ok: true, message: { type: "call", seq: data.seq, tool: data.tool, args: data.args } };
    }
    case "done":
      return parseDone(data.result);
    default:
      return fail("a message of an unknown type");
  }
}

function parseDone(result: unknown): ParsedWorkerMessage {
  if (!isPlainObject(result)) return fail("a done message without a result");
  if (result.ok === true) {
    return { ok: true, message: { type: "done", result: { ok: true, value: result.value, ...(result.truncated === true ? { truncated: true } : {}) } } };
  }
  if (result.ok === false && typeof result.kind === "string" && typeof result.message === "string") {
    return { ok: true, message: { type: "done", result: { ok: false, kind: result.kind, message: result.message } } };
  }
  return fail("a done message with a malformed result");
}
