import { describe, expect, it } from "vitest";
import { mergeSettings, retiredSettingsNotices, type AgenticChatSettings } from "../../../src/settings-schema";
import { retiredCommandHint } from "../../../src/ui/commands";

function load(stored: unknown): AgenticChatSettings {
  return mergeSettings(stored as Partial<AgenticChatSettings>);
}

// These exact sentences are user-visible copy shown after an upgrade; a change here is a product change.
describe("retiredSettingsNotices", () => {
  it("names the user's working directories and points at Ignored files", () => {
    const notices = retiredSettingsNotices({
      approval: { mutating: "ask", perTool: {}, workingDirs: ["Projects", "Inbox"] },
    });
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("Projects");
    expect(notices[0]).toContain("Inbox");
    expect(notices[0]).toContain("Working directories were removed in this version.");
    expect(notices[0]).toContain("The agent can now read the whole vault without asking.");
    expect(notices[0]).toContain("Settings → Agent → Ignored files");
  });

  it("still reports an empty or malformed workingDirs value without crashing", () => {
    for (const workingDirs of [[], "Notes", null, { path: "Notes" }, [3, "Work"]]) {
      const notices = retiredSettingsNotices({ approval: { workingDirs } });
      expect(notices).toHaveLength(1);
      expect(notices[0]).toContain("Working directories were removed");
    }
    expect(retiredSettingsNotices({ approval: { workingDirs: [3, "Work"] } })[0]).toContain("Work");
  });

  it("says a retired plan mode now starts in Safe mode", () => {
    const notices = retiredSettingsNotices({ mode: "plan" });
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatch(/Plan mode was removed/);
    expect(notices[0]).toContain("Safe mode");
    expect("mode" in load({ mode: "plan" })).toBe(false);
  });

  it("says a chosen output style was removed, but not the default style", () => {
    const notices = retiredSettingsNotices({ outputStyle: "learning" });
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("Output styles were removed");
    expect(notices[0]).toContain("learning");
    expect(notices[0]).toContain("AGENTS.md");
    expect(retiredSettingsNotices({ outputStyle: "default" })).toEqual([]);
    expect(load({ outputStyle: "learning" })).not.toHaveProperty("outputStyle");
  });

  it("says an enabled semantic index was removed, but not a disabled one", () => {
    const notices = retiredSettingsNotices({ embeddings: { enabled: true, provider: "ollama" } });
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("semantic index was removed");
    expect(retiredSettingsNotices({ embeddings: { enabled: false } })).toEqual([]);
    expect(load({ embeddings: { enabled: true } })).not.toHaveProperty("embeddings");
  });

  it("reports both changes for a data.json with both", () => {
    expect(retiredSettingsNotices({ mode: "plan", approval: { workingDirs: ["Projects"] } })).toHaveLength(2);
  });

  it("reports nothing for current settings or no data", () => {
    expect(retiredSettingsNotices(null)).toEqual([]);
    expect(retiredSettingsNotices(undefined)).toEqual([]);
    expect(retiredSettingsNotices({ mode: "safe", approval: { mutating: "ask", perTool: {} } })).toEqual([]);
    expect(retiredSettingsNotices({ mode: "yolo" })).toEqual([]);
  });

  it("does not report again on the second load of the migrated data", () => {
    const stored = { mode: "plan", approval: { mutating: "ask", perTool: {}, workingDirs: ["Projects", "Inbox"] } };
    expect(retiredSettingsNotices(stored)).toHaveLength(2);
    // First load heals and the plugin saves the result; the next load reads that saved shape.
    const saved: unknown = JSON.parse(JSON.stringify(load(stored)));
    expect(retiredSettingsNotices(saved)).toEqual([]);
    expect(retiredSettingsNotices(JSON.parse(JSON.stringify(load(saved))))).toEqual([]);
  });
});

describe("retiredCommandHint", () => {
  it("names the replacement for each retired command", () => {
    expect(retiredCommandHint("steer")).toBe("/steer was removed: press Enter while the agent responds to steer.");
    expect(retiredCommandHint("follow-up")).toMatch(/Queue/);
    expect(retiredCommandHint("followup")).toMatch(/Queue/);
    expect(retiredCommandHint("redirect")).toMatch(/Stop/);
    expect(retiredCommandHint("history")).toMatch(/\/sessions/);
    expect(retiredCommandHint("semindex")).toMatch(/semantic index is gone/);
    expect(retiredCommandHint("thinking")).toMatch(/\/effort/);
    // U5 #4: `/status` was a subset of `/doctor`.
    expect(retiredCommandHint("status")).toMatch(/^\/status was removed: use \/doctor\./);
    expect(retiredCommandHint("add-dir")).toMatch(/Ignored files/);
  });

  it("covers every command retired by the product cuts, case-insensitively", () => {
    const retired = [
      "steer", "follow-up", "followup", "redirect", "config", "mode", "history", "semindex",
      "thinking", "todo", "todos", "add-dir", "dirs", "working-dirs",
    ];
    for (const word of retired) {
      const hint = retiredCommandHint(word);
      expect(hint, word).toMatch(new RegExp(`^/${word} was removed`));
      expect(retiredCommandHint(word.toUpperCase()), word).toBe(hint);
    }
  });

  it("returns nothing for live commands, unknown words, and /plan (still a plain prompt)", () => {
    for (const word of ["new", "sessions", "effort", "help", "my-skill", "", "constructor", "plan"]) {
      expect(retiredCommandHint(word)).toBeUndefined();
    }
  });
});
