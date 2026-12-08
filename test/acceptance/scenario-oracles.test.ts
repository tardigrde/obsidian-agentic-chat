import { describe, expect, it } from "vitest";
import { checkSession, checkSessionKeeps, checkVault, checkWire, diffVault, parseSession } from "../support/scenario-oracles";

// Each oracle must fail on the break it exists for. A check that always
// passes would make every scenario a lying test.

describe("vault oracle", () => {
  const before = { "A.md": "old", "B.md": "keep" };

  it("sees a created note, a changed note, and a removed note", () => {
    const diff = diffVault(before, { "A.md": "new", "C.md": "fresh" });
    expect(diff).toEqual({ created: { "C.md": "fresh" }, changed: { "A.md": "new" }, removed: ["B.md"] });
  });

  it("passes only when the change is exactly the expected one", () => {
    const diff = diffVault(before, { ...before, "C.md": "fresh" });
    expect(checkVault(diff, { created: { "C.md": "fresh" } })).toEqual([]);
  });

  it("fails on a write nobody expected (a denied write that happened anyway)", () => {
    const diff = diffVault(before, { ...before, "C.md": "fresh" });
    expect(checkVault(diff, {})).toEqual(["vault created: unexpected C.md"]);
  });

  it("fails on a missing write and on wrong content", () => {
    expect(checkVault(diffVault(before, before), { created: { "C.md": "x" } })).toEqual(["vault created: C.md was expected and is missing"]);
    const wrong = checkVault(diffVault(before, { ...before, "C.md": "y" }), { created: { "C.md": "x" } });
    expect(wrong[0]).toContain('has "y", expected "x"');
  });

  it("fails on an unexpected delete", () => {
    expect(checkVault(diffVault(before, { "A.md": "old" }), {})).toEqual(['vault removed: expected [], got ["B.md"]']);
  });
});

describe("session oracle", () => {
  const lines = [
    { type: "session", id: "s" },
    { type: "message", message: { role: "user", content: [{ type: "text", text: "write it" }] } },
    { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "write" }] } },
    { type: "message", message: { role: "toolResult", toolCallId: "c1", isError: false, content: [{ type: "text", text: "Created B.md" }] } },
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: "Done." }] } },
  ];
  const entries = parseSession(lines.map((line) => JSON.stringify(line)).join("\n") + "\n");

  it("passes on the recorded shape", () => {
    expect(checkSession(entries, { roles: ["user", "assistant", "toolResult", "assistant"], toolResults: { c1: { isError: false } }, contains: ["Done."], absent: ["secret"] })).toEqual([]);
  });

  it("fails on a wrong role order, a wrong error flag, a missing result, and leaked text", () => {
    expect(checkSession(entries, { roles: ["user", "assistant"] })[0]).toContain("session roles");
    expect(checkSession(entries, { toolResults: { c1: { isError: true } } })).toEqual(["session tool result c1: isError is false, expected true"]);
    expect(checkSession(entries, { toolResults: { c2: { isError: false } } })).toEqual(["session tool result c2: expected exactly one, got 0"]);
    expect(checkSession(entries, { absent: ["Created B.md"] })).toEqual(['session holds "Created B.md", which must not be there']);
    expect(checkSession(entries, { contains: ["nope"] })).toEqual(['session lacks "nope"']);
  });

  it("fails when a turn ended as an error but the scenario says it was stopped", () => {
    const stopped = parseSession(JSON.stringify({ type: "message", message: { role: "assistant", stopReason: "aborted" } }));
    expect(checkSession(stopped, { stopReasons: ["aborted"] })).toEqual([]);
    expect(checkSession(stopped, { stopReasons: ["error"] })).toEqual(['session stop reasons: expected ["error"], got ["aborted"]']);
  });

  it("throws on a line that is not JSON, so a torn file cannot pass", () => {
    expect(() => parseSession('{"type":"session"}\n{broken')).toThrow(/line 2 is not JSON/);
  });
});

describe("session keeps oracle", () => {
  const entry = (type: string, id: string) => ({ type, id });
  const before = [entry("session", "h"), entry("message", "m1"), entry("file_checkpoint", "cp1"), entry("diagnostics", "d1"), entry("future_entry", "f1")];

  it("passes when every listed entry is still there once", () => {
    const after = [...before, entry("message", "m2")];
    expect(checkSessionKeeps(before, after, ["file_checkpoint", "diagnostics"])).toEqual([]);
  });

  it("fails when a file does not hold an entry of a listed type any more", () => {
    const after = before.filter((item) => item.id !== "cp1");
    expect(checkSessionKeeps(before, after, ["file_checkpoint", "diagnostics"])).toEqual([expect.stringContaining("cp1")]);
  });

  it("accepts an entry a rewind wrote again with a new id and parent, and still fails when its content is gone", () => {
    const withBody = [{ type: "file_checkpoint", id: "cp1", path: "A.md", body: "old text" }];
    const rewritten = [{ type: "file_checkpoint", id: "new-id", parentId: "p9", path: "A.md", body: "old text" }];
    expect(checkSessionKeeps(withBody, rewritten, ["file_checkpoint"])).toEqual([]);
    expect(checkSessionKeeps(withBody, [{ ...rewritten[0], body: "other" }], ["file_checkpoint"])).toEqual([expect.stringContaining("cp1")]);
  });

  it("fails on an entry that is there twice, and ignores types that are not listed", () => {
    const after = [...before, entry("diagnostics", "d1")].filter((item) => item.id !== "f1");
    expect(checkSessionKeeps(before, after, ["diagnostics"])).toEqual([expect.stringContaining("d1")]);
    expect(checkSessionKeeps(before, after, ["file_checkpoint"])).toEqual([]);
  });
});

describe("wire oracle", () => {
  const requests = [
    { path: "/v1/chat/completions", body: { messages: [{ role: "user", content: "hello" }], tools: [{ function: { name: "read" } }, { function: { name: "write" } }] } },
    { path: "/v1/chat/completions", body: { messages: [{ role: "tool", content: "Created B.md" }] } },
  ];

  it("passes on the expected count, content, and tools", () => {
    expect(checkWire(requests, { requests: 2, bodyContains: [{ request: 1, text: "Created B.md" }], bodyAbsent: ["secret"], toolsOffered: ["write"] })).toEqual([]);
  });

  it("fails on a wrong count, missing text, a leaked string, and a missing tool", () => {
    expect(checkWire(requests, { requests: 3 })).toEqual(["wire: expected 3 chat requests, got 2"]);
    expect(checkWire(requests, { bodyContains: [{ request: 0, text: "Created" }] })).toEqual(['wire: request 0 lacks "Created"']);
    expect(checkWire(requests, { bodyAbsent: ["hello"] })).toEqual(['wire: request 0 holds "hello", which must not reach the model']);
    expect(checkWire(requests, { toolsOffered: ["delete"] })).toEqual(["wire: request 0 does not offer the delete tool"]);
    expect(checkWire(requests, { toolsAbsent: ["write"] })).toEqual(["wire: request 0 offers the write tool, which it must not"]);
    expect(checkWire(requests, { toolsAbsent: ["write"], toolsRequest: 1 })).toEqual([]);
    expect(checkWire(requests, { custom: (all) => (all.length === 2 ? ["custom failure"] : []) })).toEqual(["custom failure"]);
  });
});
