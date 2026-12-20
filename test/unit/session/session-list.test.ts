import { describe, expect, it } from "vitest";
import {
  applySessionRename,
  emptySessionMessage,
  filterSessions,
  removeSessionByPath,
  resolveSessionRename,
  restoreSessionAt,
  sessionRenameDraft,
  sessionRows,
  sessionTitle,
} from "../../../src/ui/session-list-state";
import type { SessionInfo } from "../../../src/session/session-manager";
import { assemblePrompt } from "../../../src/agent/prompt-context";

function session(over: Partial<SessionInfo>): SessionInfo {
  return {
    id: "id",
    path: "sessions/x.jsonl",
    createdAt: "2026-06-15T00:00:00Z",
    updatedAt: "2026-06-15T00:00:00Z",
    messageCount: 2,
    firstMessage: "",
    ...over,
  };
}

describe("filterSessions", () => {
  const sessions = [
    session({ path: "a", name: "Vault cleanup plan", firstMessage: "help me tidy notes" }),
    session({ path: "b", firstMessage: "What is RAG?" }),
    session({ path: "c", name: "Recipes", firstMessage: "pasta ideas" }),
  ];

  it("returns everything for an empty query", () => {
    expect(filterSessions(sessions, "")).toHaveLength(3);
    expect(filterSessions(sessions, "   ")).toHaveLength(3);
  });

  it("matches the custom name case-insensitively", () => {
    expect(filterSessions(sessions, "RECIPES").map((s) => s.path)).toEqual(["c"]);
  });

  it("matches the first message when there is no name", () => {
    expect(filterSessions(sessions, "rag").map((s) => s.path)).toEqual(["b"]);
  });

  it("matches substrings across both name and first message", () => {
    expect(filterSessions(sessions, "pasta").map((s) => s.path)).toEqual(["c"]);
    expect(filterSessions(sessions, "tidy").map((s) => s.path)).toEqual(["a"]);
  });

  it("returns nothing when no session matches", () => {
    expect(filterSessions(sessions, "zzz")).toHaveLength(0);
  });

  it("does not match text hidden inside the context preamble", () => {
    const hidden = session({ path: "d", firstMessage: "<context>\n[[Secret.md]]\n</context>\n\nHello" });
    expect(filterSessions([hidden], "secret")).toHaveLength(0);
    expect(filterSessions([hidden], "hello").map((s) => s.path)).toEqual(["d"]);
  });

  it("matches the title the row shows: whitespace collapsed and one Unicode form", () => {
    const multiline = session({ path: "e", firstMessage: "first\nprompt\twith  spaces" });
    expect(filterSessions([multiline], "first prompt with spaces").map((s) => s.path)).toEqual(["e"]);
    const nfc = "Café";
    const accented = session({ path: "f", firstMessage: `note ${nfc.normalize("NFD")}` });
    expect(filterSessions([accented], `note ${nfc}`).map((s) => s.path)).toEqual(["f"]);
  });
});

describe("sessionRows", () => {
  it("maps filtered sessions to render-ready rows and marks the active row", () => {
    const rows = sessionRows(
      [
        session({ path: "a", name: "Active chat", messageCount: 1, updatedAt: "2026-06-15T10:00:00Z" }),
        session({ path: "b", name: "Other chat", messageCount: 3, updatedAt: "invalid-date" }),
      ],
      "chat",
      "a",
    );

    expect(rows.map((row) => ({ path: row.session.path, title: row.title, active: row.active }))).toEqual([
      { path: "a", title: "Active chat", active: true },
      { path: "b", title: "Other chat", active: false },
    ]);
    expect(rows[0].meta).toContain("1 message");
    expect(rows[1].meta).toBe("3 messages · ");
  });

  it("A03-M25: names a newer-format row and says why it cannot open", () => {
    const rows = sessionRows([session({ path: "sessions/future.jsonl", newerVersion: 2 })], "", null);
    expect(rows[0]?.title).toBe("Newer-format conversation (future.jsonl)");
    expect(rows[0]?.meta).toContain("newer version (format 2)");
    expect(rows[0]?.meta).toContain("Update Agentic Chat");
  });

  it("returns the correct empty-state copy", () => {
    expect(emptySessionMessage(0)).toBe("No saved conversations yet.");
    expect(emptySessionMessage(2)).toBe("No conversations match your search.");
  });
});

describe("session row state helpers", () => {
  it("removes a session by path without mutating the original list", () => {
    const sessions = [session({ path: "a" }), session({ path: "b" })];
    const next = removeSessionByPath(sessions, "a");

    expect(next.map((item) => item.path)).toEqual(["b"]);
    expect(sessions.map((item) => item.path)).toEqual(["a", "b"]);
  });

  it("restores an optimistically removed session at its original index", () => {
    const a = session({ path: "a" });
    const b = session({ path: "b" });
    const c = session({ path: "c" });
    const remaining = removeSessionByPath([a, b, c], "b");

    const restored = restoreSessionAt(remaining, b, 1);

    expect(restored.map((item) => item.path)).toEqual(["a", "b", "c"]);
    // The input list is not mutated.
    expect(remaining.map((item) => item.path)).toEqual(["a", "c"]);
  });

  it("clamps an out-of-range restore index to the end of the list", () => {
    const a = session({ path: "a" });
    const b = session({ path: "b" });

    expect(restoreSessionAt([a], b, 5).map((item) => item.path)).toEqual(["a", "b"]);
    expect(restoreSessionAt([a], b, -1).map((item) => item.path)).toEqual(["a", "b"]);
  });

  it("does not duplicate a session that is already present", () => {
    const a = session({ path: "a" });
    const b = session({ path: "b" });

    expect(restoreSessionAt([a, b], b, 0).map((item) => item.path)).toEqual(["a", "b"]);
  });

  it("builds display titles from custom names, first prompts, whitespace, and long text", () => {
    expect(sessionTitle(session({ name: "  Named chat  ", firstMessage: "ignored" }))).toBe("Named chat");
    expect(sessionTitle(session({ firstMessage: "first\nprompt" }))).toBe("first prompt");
    expect(sessionTitle(session({ firstMessage: "   " }))).toBe("(no messages)");
    expect(sessionTitle(session({ firstMessage: "x".repeat(90) }))).toBe(`${"x".repeat(80)}…`);
  });

  it("uses the same empty wording for a first prompt that is only a context block", () => {
    expect(sessionTitle(session({ firstMessage: "<context>\n[[A.md]]\n</context>" }))).toBe("(no messages)");
  });

  it("prefills rename from the custom name or first prompt", () => {
    expect(sessionRenameDraft(session({ name: "  Custom  ", firstMessage: "first" }))).toBe("Custom");
    expect(sessionRenameDraft(session({ firstMessage: "first prompt" }))).toBe("first prompt");
  });

  it("resolves rename commits, clears, no-ops, and cancels", () => {
    const named = session({ name: "Current", firstMessage: "first" });
    const unnamed = session({ firstMessage: "first" });

    expect(resolveSessionRename(named, "Next", true)).toBe("Next");
    expect(resolveSessionRename(named, "   ", true)).toBe("");
    expect(resolveSessionRename(named, "Current", true)).toBeNull();
    expect(resolveSessionRename(unnamed, "   ", true)).toBeNull();
    expect(resolveSessionRename(named, "Next", false)).toBeNull();
  });

  it("applies persisted rename state immutably", () => {
    const original = session({ name: "Old", firstMessage: "first" });
    expect(applySessionRename(original, "New")).toEqual({ ...original, name: "New" });
    expect(applySessionRename(original, "")).toEqual({ ...original, name: undefined });
    expect(original.name).toBe("Old");
  });
});

describe("unnamed sessions whose first prompt carries attached context", () => {
  const prompt = assemblePrompt(
    '<context>\nThe user attached the following from their vault:\nActive note "Approval Test.md":\nHELLO FROM QA\n</context>',
    "Append the line 'QA write test' to Approval Test.md",
  );
  const unnamed = session({ firstMessage: prompt });

  it("titles the row with the user's request, not the context block", () => {
    expect(sessionTitle(unnamed)).toBe("Append the line 'QA write test' to Approval Test.md");
  });

  it("prefills rename with the user's request on one line", () => {
    expect(sessionRenameDraft(unnamed)).toBe("Append the line 'QA write test' to Approval Test.md");
  });

  it("saves nothing when the field loses focus with the draft unchanged", () => {
    // An <input type=text> drops newlines from its value, so compare that value.
    const inputValue = sessionRenameDraft(unnamed).replace(/[\r\n]/g, "");
    expect(resolveSessionRename(unnamed, inputValue, true)).toBeNull();
    const multiLine = session({ firstMessage: "first line\nsecond line" });
    expect(sessionRenameDraft(multiLine)).toBe("first line second line");
    expect(resolveSessionRename(multiLine, sessionRenameDraft(multiLine), true)).toBeNull();
  });
});
