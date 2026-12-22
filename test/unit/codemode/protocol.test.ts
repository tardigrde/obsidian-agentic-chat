import { describe, expect, it } from "vitest";
import { MAX_MESSAGE_BYTES } from "../../../src/codemode/limits";
import { parseWorkerMessage } from "../../../src/codemode/protocol";

const expect1 = { toolNames: new Set(["read", "mcp__git__log"]), nextSeq: 1 };

describe("worker messages are untrusted input", () => {
  it("accepts the five well-formed messages", () => {
    expect(parseWorkerMessage({ type: "ready" }, expect1)).toEqual({ ok: true, message: { type: "ready" } });
    expect(parseWorkerMessage({ type: "unavailable", reason: "no crypto" }, expect1)).toEqual({ ok: true, message: { type: "unavailable", reason: "no crypto" } });
    expect(parseWorkerMessage({ type: "call", seq: 1, tool: "read", args: { path: "a.md" } }, expect1)).toEqual({
      ok: true,
      message: { type: "call", seq: 1, tool: "read", args: { path: "a.md" } },
    });
    expect(parseWorkerMessage({ type: "done", result: { ok: true, value: [1, 2] } }, expect1)).toEqual({ ok: true, message: { type: "done", result: { ok: true, value: [1, 2] } } });
    expect(parseWorkerMessage({ type: "done", result: { ok: false, kind: "ExecutionFailure", message: "Error: x" } }, expect1)).toEqual({
      ok: true,
      message: { type: "done", result: { ok: false, kind: "ExecutionFailure", message: "Error: x" } },
    });
  });

  it.each([
    ["not an object", "call"],
    ["an array", [{ type: "ready" }]],
    ["an unknown type", { type: "eval", code: "1" }],
    ["a call to an undeclared tool", { type: "call", seq: 1, tool: "write", args: {} }],
    ["a call out of order", { type: "call", seq: 2, tool: "read", args: {} }],
    ["a call with a replayed seq", { type: "call", seq: 0, tool: "read", args: {} }],
    ["a call with a fractional seq", { type: "call", seq: 1.5, tool: "read", args: {} }],
    ["a call with array args", { type: "call", seq: 1, tool: "read", args: ["a.md"] }],
    ["a call with string args", { type: "call", seq: 1, tool: "read", args: "a.md" }],
    ["a call with no args", { type: "call", seq: 1, tool: "read" }],
    ["a done without a result", { type: "done" }],
    ["a done with a malformed failure", { type: "done", result: { ok: false, kind: 3 } }],
    ["an unavailable without a reason", { type: "unavailable" }],
    ["a message that is not JSON data", { type: "ready", n: 10n }],
  ])("rejects %s", (_name, data) => {
    expect(parseWorkerMessage(data, expect1).ok).toBe(false);
  });

  it("rejects a message over the size cap, and keeps one at the cap", () => {
    const filler = (bytes: number) => "x".repeat(bytes - JSON.stringify({ type: "call", seq: 1, tool: "read", args: { a: "" } }).length);
    expect(parseWorkerMessage({ type: "call", seq: 1, tool: "read", args: { a: filler(MAX_MESSAGE_BYTES) } }, expect1).ok).toBe(true);
    expect(parseWorkerMessage({ type: "call", seq: 1, tool: "read", args: { a: filler(MAX_MESSAGE_BYTES + 1) } }, expect1).ok).toBe(false);
  });

  it("checks a tool name exactly, not by prefix", () => {
    expect(parseWorkerMessage({ type: "call", seq: 1, tool: "rea", args: {} }, expect1).ok).toBe(false);
    expect(parseWorkerMessage({ type: "call", seq: 1, tool: "mcp__git__log2", args: {} }, expect1).ok).toBe(false);
  });
});
