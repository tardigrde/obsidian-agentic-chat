import { describe, expect, it } from "vitest";
import { deniedRan, NO_FACTS, OracleLog, redrawLoss, untypedMessage, type ChatParts } from "../../scripts/chaos/oracles";

const audit = (toolName: string, decision: string, timestamp: string): string =>
  JSON.stringify({ type: "action_audit", event: { category: "approval", action: "decision", toolName, decision, timestamp } });

describe("chaos checks that hold in every state", () => {
  it("reports a tool that ran although the settings deny it", () => {
    const denied = new Map([["read", Date.parse("2026-01-02T00:00:00Z")]]);
    const later = "2026-01-02T00:00:05Z";
    expect(deniedRan([audit("read", "auto-approved", later)], denied)).toHaveLength(1);
    expect(deniedRan([audit("read", "approved", later)], denied)).toHaveLength(1);
    expect(deniedRan([audit("read", "denied", later), audit("write", "approved", later), audit("read", "approved", "2026-01-01T00:00:00Z")], denied)).toEqual([]);
  });

  it("reports a turn that runs with no Stop, when it lasts", () => {
    const log = new OracleLog();
    const facts = [{ ...NO_FACTS, noStop: true }];
    expect(log.check(facts)).toEqual([]);
    expect(log.check(facts).map((finding) => finding.oracle)).toEqual(["no-stop"]);
  });

  it("reports chat lines that a redraw moved", () => {
    const parts = (order: string[]): ChatParts => ({ user: [], assistant: [], steps: [], order, running: false, waiting: false });
    expect(redrawLoss(parts(["Read a note", "Let me look first."]), parts(["Let me look first.", "Read a note"]))[0]?.message).toContain("moved");
    expect(redrawLoss(parts(["a", "b"]), parts(["a", "x", "b"]))).toEqual([]);
    const mine = { ...parts(["Read a note", "Write a table"]), user: ["Write a table"] };
    expect(redrawLoss(mine, { ...mine, order: ["Write a table", "Read a note"] })[0]?.message).toContain("a message of yours moved");
  });

  it("reports a message shown as the user's that nobody typed", () => {
    const typed = ["/skill fuzz-notes today", "What is in my vault?"];
    expect(untypedMessage(["/skill fuzz-notes today", "Attached: Notes/Seed.mdWhat is in my vault?", "long question 3"], typed)).toBeUndefined();
    expect(untypedMessage(["List the notes, then say what they are about. today"], typed)?.message).toContain("nobody typed");
  });
});
