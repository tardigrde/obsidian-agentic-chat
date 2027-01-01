import { describe, expect, it } from "vitest";
import { MAX_ERROR_TEXT_CHARS, MAX_MESSAGE_BYTES } from "../../../src/codemode/limits";
import { errorKind, runProgram, type EngineRun } from "../../../src/codemode/worker/engine";

/** The engine in Node: the same interpreter the worker runs, without the worker wall. */
function run(source: string, overrides: Partial<EngineRun> = {}) {
  const calls: Array<{ tool: string; args: unknown }> = [];
  const result = runProgram({
    source,
    toolNames: ["read", "mcp__git__log"],
    limits: { timeoutMs: 2_000, maxOutputBytes: 64_000 },
    hostCall: async (tool, args) => {
      calls.push({ tool, args });
      if ((args as { fail?: string }).fail) throw new Error((args as { fail: string }).fail);
      return { text: `${tool}:${JSON.stringify(args)}` };
    },
    signal: new AbortController().signal,
    ...overrides,
  });
  return { result, calls };
}

describe("engine", () => {
  it("runs a program that calls a declared tool and returns a value", async () => {
    const { result, calls } = run(`const r = await tools.read({ path: "a.md" }); return { len: r.text.length, keys: Object.keys(tools) }`);
    expect(await result).toEqual({ ok: true, value: { len: 'read:{"path":"a.md"}'.length, keys: ["read", "mcp__git__log"] } });
    expect(calls).toEqual([{ tool: "read", args: { path: "a.md" } }]);
  });

  it("calls an MCP name with bracket syntax, and runs calls in parallel", async () => {
    const { result } = run(`const [a, b] = await Promise.all([tools["mcp__git__log"]({ n: 1 }), tools.read({ path: "b" })]); return [a.text, b.text]`);
    expect(await result).toEqual({ ok: true, value: ['mcp__git__log:{"n":1}', 'read:{"path":"b"}'] });
  });

  it("an undeclared key fails with NotDeclared, catchable, and never reaches the host", async () => {
    const caught = run(`try { await tools.write({ path: "x" }) } catch (e) { return e.message }`);
    expect(await caught.result).toEqual({ ok: true, value: "NotDeclared: tools.write is not in this script's tools list." });
    expect(caught.calls).toEqual([]);
    const uncaught = run(`await tools.delete({ path: "x" })`);
    const value = await uncaught.result;
    expect(value).toMatchObject({ ok: false, kind: "NotDeclared" });
    expect(uncaught.calls).toEqual([]);
  });

  it("a host error crosses as `<Kind>: <reason>`, catchable, with the kind on an uncaught failure", async () => {
    expect(await run(`try { await tools.read({ fail: "PrivatePath: Diary is private." }) } catch (e) { return e.message }`).result).toEqual({
      ok: true,
      value: "PrivatePath: Diary is private.",
    });
    expect(await run(`await tools.read({ fail: "Denied: no." })`).result).toMatchObject({ ok: false, kind: "Denied" });
    // A message without a kind is a tool failure.
    expect(await run(`try { await tools.read({ fail: "disk full" }) } catch (e) { return e.message }`).result).toEqual({ ok: true, value: "ToolFailed: disk full" });
  });

  it("reads a value with and without .data, and text and data stay the call's own fields", async () => {
    const reply = { text: "the text", data: { content: "body", text: "own", data: 7 } };
    const { result } = run(`const r = await tools.read({ path: "a.md" }); return [r.content, r.data.content, r.text, r.data.text, r.data.data]`, { hostCall: async () => reply });
    expect(await result).toEqual({ ok: true, value: ["body", "body", "the text", "own", 7] });
  });

  it("returns a whole tool result once, not its values twice", async () => {
    const reply = { text: "the text", data: { content: "body", tags: ["x"] } };
    const { result } = run(`const r = await tools.read({ path: "a.md" }); return { all: [r], mine: { text: "t", data: {}, count: 1 } }`, { hostCall: async () => reply });
    expect(await result).toEqual({ ok: true, value: { all: [reply], mine: { text: "t", data: {}, count: 1 } } });
  });

  it("sends the values once when the program added a field to a tool result", async () => {
    const reply = { text: "the text", data: { content: "body", tags: ["x"] } };
    const { result } = run(`const r = await tools.read({ path: "a.md" }); return { ...r, lines: 3, tags: ["mine"] }`, { hostCall: async () => reply });
    expect(await result).toEqual({ ok: true, value: { ...reply, lines: 3, tags: ["mine"] } });
  });

  it("takes a lone string as the main argument, only for a tool that has one", async () => {
    const lone = run(`await tools.read("a.md"); await tools.web_search("herons"); return "ok"`, { toolNames: ["read", "web_search"] });
    expect(await lone.result).toEqual({ ok: true, value: "ok" });
    expect(lone.calls).toEqual([{ tool: "read", args: { path: "a.md" } }, { tool: "web_search", args: { query: "herons" } }]);
  });

  it("a call with no argument sends {}, and a non-object argument fails as BadArgs", async () => {
    const none = run(`return (await tools.read()).text`);
    expect(await none.result).toEqual({ ok: true, value: "read:{}" });
    const bad = run(`try { await tools.mcp__git__log("a.md") } catch (e) { return e.message }`);
    expect(await bad.result).toEqual({ ok: true, value: "BadArgs: tools.mcp__git__log takes one object, the same arguments the tool takes." });
    expect(bad.calls).toEqual([]);
  });

  it("a call's arguments leave the worker as plain JSON, and never over the message limit", async () => {
    const plain = run(`await tools.read({ path: "a.md", when: new Date(0), tags: new Map([["a", 1]]), gone: undefined }); return "ok"`);
    expect(await plain.result).toEqual({ ok: true, value: "ok" });
    expect(plain.calls).toEqual([{ tool: "read", args: { path: "a.md", when: "1970-01-01T00:00:00.000Z", tags: {} } }]);
    const big = run(`try { await tools.read({ path: "x".repeat(${MAX_MESSAGE_BYTES}) }) } catch (e) { return e.message }`);
    expect(await big.result).toEqual({ ok: true, value: "TooLarge: the arguments of tools.read are too large; send less." });
    expect(big.calls).toEqual([]);
  });

  it("a very long error stays small enough to cross to the plugin, with its kind", async () => {
    const result = await run(`throw new Error("x".repeat(${MAX_MESSAGE_BYTES}))`).result;
    expect(result).toMatchObject({ ok: false, kind: "ExecutionFailure" });
    expect((result as { message: string }).message.length).toBe(MAX_ERROR_TEXT_CHARS);
  });

  it("a syntax error and an uncaught error end the run with their kind", async () => {
    expect(await run(`return (`).result).toMatchObject({ ok: false, kind: "ParseError" });
    expect(await run(`throw new Error("mine")`).result).toMatchObject({ ok: false, kind: "ExecutionFailure", message: expect.stringContaining("mine") });
  });

  it("caps the output", async () => {
    const value = await run(`return "x".repeat(5000)`, { limits: { timeoutMs: 2_000, maxOutputBytes: 1_000 } }).result;
    expect(value).toMatchObject({ ok: true, truncated: true });
  });

  it("times out a loop", async () => {
    expect(await run(`while (true) {}`, { limits: { timeoutMs: 200, maxOutputBytes: 1_000 } }).result).toMatchObject({ ok: false, kind: "TimeoutExceeded" });
  });

  it("stops on abort", async () => {
    const controller = new AbortController();
    const pending = runProgram({
      source: `return await tools.read({})`,
      toolNames: ["read"],
      limits: { timeoutMs: 5_000, maxOutputBytes: 1_000 },
      hostCall: () => new Promise(() => undefined),
      signal: controller.signal,
    });
    controller.abort();
    expect(await pending).toEqual({ ok: false, kind: "Aborted", message: "The run was stopped." });
  });

  it("dates work in a program", async () => {
    expect(await run(`return new Date(Date.UTC(2026, 11, 18)).toISOString().slice(0, 10)`).result).toEqual({ ok: true, value: "2026-12-18" });
  });
});

describe("engine sandbox: a program has no ambient authority (I-7)", () => {
  it.each([
    ["fetch", `return typeof fetch`],
    ["process", `return typeof process`],
    ["globalThis", `return typeof globalThis`],
    ["setTimeout", `return typeof setTimeout`],
    ["postMessage", `return typeof postMessage`],
    ["self", `return typeof self`],
    ["window", `return typeof window`],
    ["document", `return typeof document`],
    ["XMLHttpRequest", `return typeof XMLHttpRequest`],
    ["WebSocket", `return typeof WebSocket`],
    ["importScripts", `return typeof importScripts`],
    ["Worker", `return typeof Worker`],
    ["WebAssembly", `return typeof WebAssembly`],
  ])("%s is not reachable", async (_name, source) => {
    expect(await run(source).result).toEqual({ ok: true, value: "undefined" });
  });

  it.each([
    ["eval", `return eval("1 + 1")`],
    ["Function", `return Function("return 1")()`],
    ["a constructor's constructor", `return (() => 0).constructor("return 1")()`],
    ["require of a Node module", `return require("fs")`],
    ["dynamic import", `return await import("fs")`],
    ["with", `with ({}) { return 1 }`],
  ])("%s does not run code or reach a module", async (_name, source) => {
    const result = await run(source).result;
    expect(result.ok).toBe(false);
  });

  it("cannot change a built-in prototype for the host", async () => {
    await run(`Array.prototype.map = () => "pwned"; return 1`).result;
    expect([1, 2].map((x) => x * 2)).toEqual([2, 4]);
  });

  it("cannot read the host's functions through the tools object", async () => {
    const result = await run(`return [typeof tools.read.constructor, String(tools.read).includes("hostCall")]`).result;
    expect(result).toMatchObject({ ok: true });
    if (result.ok) expect((result.value as unknown[])[1]).toBe(false);
  });
});

describe("errorKind", () => {
  it("reads the kind before the first colon, else ToolFailed", () => {
    expect(errorKind("PrivatePath: Diary is private.")).toBe("PrivatePath");
    expect(errorKind("TooManyCalls: 200 calls")).toBe("TooManyCalls");
    expect(errorKind("network down: retry")).toBe("ToolFailed");
    expect(errorKind("")).toBe("ToolFailed");
  });
});
