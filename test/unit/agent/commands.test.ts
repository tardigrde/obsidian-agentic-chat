import { describe, expect, it } from "vitest";
import {
  parseSlashInput,
  resolveCommand,
  retiredCommandHint,
  SLASH_COMMANDS,
  slashInputTailAfterFirst,
  visibleCommands,
} from "../../../src/ui/commands";

const REMOVED_COMMANDS = ["config", "project", "steer", "follow-up", "redirect", "todo", "plan", "add-dir", "dirs"] as const;
const REMOVED_ALIASES = [
  "mode",
  "projects",
  "history",
  "semindex",
  "adddir",
  "working-dirs",
  "todos",
  "followup",
  "thinking",
  "planning",
  "endplan",
] as const;
const SUPPORTED_COMMANDS = [
  "usage",
  "doctor",
  "sessions",
  "effort",
] as const;

describe("SLASH_COMMANDS", () => {
  it("has unique canonical names", () => {
    const names = SLASH_COMMANDS.map((c) => c.name);
    expect(new Set(names).size).toBe(names.length);
  });
});

describe("visibleCommands", () => {
  it("lists only the supported commands", () => {
    const names = visibleCommands().map((c) => c.name);
    expect(names).toEqual(SLASH_COMMANDS.map((c) => c.name));
    for (const removed of REMOVED_COMMANDS) expect(names).not.toContain(removed);
  });
});

describe("resolveCommand", () => {
  it("resolves a canonical name case-insensitively", () => {
    expect(resolveCommand("NEW")?.name).toBe("new");
  });

  it("resolves every supported command", () => {
    for (const name of SUPPORTED_COMMANDS) expect(resolveCommand(name)?.name).toBe(name);
  });

  it.each([...REMOVED_COMMANDS, ...REMOVED_ALIASES])("does not resolve the removed word %s", (word) => {
    expect(resolveCommand(word)).toBeUndefined();
    expect(parseSlashInput(`/${word}`).command).toBeUndefined();
  });

  it("does not resolve the removed working-directory commands or their aliases", () => {
    for (const word of ["add-dir", "dirs", "adddir", "working-dirs"]) {
      expect(resolveCommand(word)).toBeUndefined();
      expect(parseSlashInput(`/${word}`).command).toBeUndefined();
    }
  });

  it("drops the retired diagnostics/diag aliases", () => {
    expect(resolveCommand("diag")).toBeUndefined();
    expect(resolveCommand("diagnostics")).toBeUndefined();
    expect(resolveCommand("doctor")?.name).toBe("doctor");
  });

  it("returns undefined for an unknown word", () => {
    expect(resolveCommand("nope")).toBeUndefined();
  });
});

describe("parseSlashInput", () => {
  it("parses canonical commands with trimmed argument strings", () => {
    const input = parseSlashInput("/sessions start folder Research/Notes");

    expect(input.word).toBe("sessions");
    expect(input.command?.name).toBe("sessions");
    expect(input.argString).toBe("start folder Research/Notes");
    expect(input.args).toEqual(["start", "folder", "Research/Notes"]);
  });

  it("keeps multiline argument tails for commands such as init and compact", () => {
    const input = parseSlashInput("/compact preserve\nopen bugs");

    expect(input.command?.name).toBe("compact");
    expect(input.argString).toBe("preserve\nopen bugs");
  });

  it("keeps alias-shaped words unresolved", () => {
    expect(parseSlashInput("/history").command).toBeUndefined();
    expect(parseSlashInput("/followup remind me").command).toBeUndefined();
  });

  it("keeps bare skill names unresolved for ChatView fallback handling", () => {
    const input = parseSlashInput("/daily-summary Inbox.md");

    expect(input.word).toBe("daily-summary");
    expect(input.command).toBeUndefined();
    expect(input.argString).toBe("Inbox.md");
  });

  it("returns the tail after the first positional argument", () => {
    const input = parseSlashInput("/skill   summarize   Daily.md with context");

    expect(input.args).toEqual(["summarize", "Daily.md", "with", "context"]);
    expect(slashInputTailAfterFirst(input)).toBe("Daily.md with context");
    expect(slashInputTailAfterFirst(parseSlashInput("/skill"))).toBe("");
  });
});

describe("retiredCommandHint", () => {
  // `/plan` has no hint of its own: it is an unknown command, which the app test covers.
  it("answers every removed command with what to do now", () => {
    for (const name of ["steer", "follow-up", "redirect", "todo", "todos", "mode", "config", "project"]) {
      expect(retiredCommandHint(name), `/${name}`).toBeTruthy();
    }
  });

  it("points /mode to the composer toggle only, not to a Settings row that does not exist", () => {
    const hint = retiredCommandHint("mode");
    expect(hint).toContain("Safe/YOLO toggle in the composer");
    expect(hint).not.toContain("Settings");
  });
});
