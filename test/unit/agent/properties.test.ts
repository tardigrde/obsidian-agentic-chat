import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type ApprovalPolicy, type ApprovalSettings } from "../../../src/agent/approval";
import { resolveToolPolicy } from "../../../src/agent/approval-policy";
import type { AgentMode } from "../../../src/agent/modes";
import { emptySpendLedger, healSpendLedger, ledgerSpent, recordSpend } from "../../../src/agent/spend-ledger";
import { MUTATING_TOOLS } from "../../../src/tools/tool-contracts";

/**
 * Properties: laws that must hold for every input, not for the inputs a person
 * thought of. A failure prints a minimal counterexample and its seed. Fixed
 * `numRuns` and a fixed seed keep the suite the same on every machine; change the
 * seed to explore. Each property states the rule it guards.
 */

const RUNS = { numRuns: 200, seed: 20261208 };

const policy = fc.constantFrom<ApprovalPolicy>("allow", "ask", "deny");
const mode = fc.constantFrom<AgentMode>("safe", "yolo");
const toolName = fc.constantFrom("read", "write", "edit", "delete", "rename", "search", "subagent", "made_up_tool");
const approval = fc.record({
  perTool: fc.dictionary(toolName, policy),
}) as fc.Arbitrary<ApprovalSettings>;

const resolveModePolicy = (selected: AgentMode, settings: ApprovalSettings, tool: string) =>
  resolveToolPolicy({ family: "vault", mode: selected, approval: settings, toolName: tool, args: {} });

describe("approval: the order of the rules holds for every setting", () => {
  it("YOLO never turns a Deny row into allow", async () => {
    await fc.assert(
      fc.property(approval, toolName, (settings, tool) => {
        const withDeny = { perTool: { ...settings.perTool, [tool]: "deny" as const } };
        expect(resolveModePolicy("yolo", withDeny, tool).policy).toBe("deny");
      }),
      RUNS,
    );
  });

  it("a per-tool setting always wins, in both modes", async () => {
    await fc.assert(
      fc.property(approval, toolName, policy, mode, (settings, tool, chosen, selected) => {
        const set = { ...settings, perTool: { ...settings.perTool, [tool]: chosen } };
        expect(resolveModePolicy(selected, set, tool).policy).toBe(chosen);
      }),
      RUNS,
    );
  });

  it("YOLO only changes a mutating ask, and only to allow", async () => {
    await fc.assert(
      fc.property(approval, toolName, (settings, tool) => {
        const safe = resolveModePolicy("safe", settings, tool).policy;
        const yolo = resolveModePolicy("yolo", settings, tool).policy;
        if (safe === yolo) return;
        expect(safe).toBe("ask");
        expect(yolo).toBe("allow");
        expect(MUTATING_TOOLS.has(tool)).toBe(true);
      }),
      RUNS,
    );
  });

  it("a tool that does not change the vault is never asked or denied without a per-tool setting", async () => {
    await fc.assert(
      fc.property(approval, mode, (settings, selected) => {
        const bare = { ...settings, perTool: {} };
        expect(resolveModePolicy(selected, bare, "read").policy).toBe("allow");
      }),
      RUNS,
    );
  });
});

describe("spend ledger: the total is the sum of its parts", () => {
  const amount = fc.oneof(
    fc.double({ min: 0, max: 50, noNaN: true }),
    fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, 0),
  );
  const day = fc.date({ min: new Date("2026-01-01"), max: new Date("2027-12-31"), noInvalidDate: true });

  it("the total never goes down, and is never NaN or infinite, whatever is recorded", async () => {
    await fc.assert(
      fc.property(fc.array(fc.tuple(amount, day), { maxLength: 40 }), (calls) => {
        const ledger = emptySpendLedger();
        let last = 0;
        for (const [usd, when] of calls) {
          recordSpend(ledger, usd, when);
          const total = ledgerSpent(ledger);
          expect(Number.isFinite(total)).toBe(true);
          expect(total).toBeGreaterThanOrEqual(last);
          last = total;
        }
      }),
      RUNS,
    );
  });

  it("the total equals the sum of the valid amounts, however they fall across days", async () => {
    await fc.assert(
      fc.property(fc.array(fc.tuple(amount, day), { maxLength: 40 }), (calls) => {
        const ledger = emptySpendLedger();
        for (const [usd, when] of calls) recordSpend(ledger, usd, when);
        const valid = calls.map(([usd]) => usd).filter((usd) => Number.isFinite(usd) && usd > 0);
        const expected = valid.reduce((sum, usd) => sum + usd, 0);
        expect(ledgerSpent(ledger)).toBeCloseTo(expected, 6);
      }),
      RUNS,
    );
  });

  it("a stored ledger with junk heals to finite, non-negative buckets and keeps the good ones", async () => {
    await fc.assert(
      fc.property(fc.dictionary(fc.string({ maxLength: 12 }), fc.anything()), (days) => {
        const healed = healSpendLedger({ days });
        for (const [key, value] of Object.entries(healed.days)) {
          expect(key).toMatch(/^\d{4}-\d{2}-\d{2}$/);
          expect(Number.isFinite(value) && value >= 0).toBe(true);
        }
        expect(Number.isFinite(ledgerSpent(healed))).toBe(true);
      }),
      RUNS,
    );
  });

  it("a stored ledger keeps every good bucket exactly, whatever junk sits beside it", async () => {
    const goodDay = fc.date({ min: new Date("2026-01-01"), max: new Date("2027-12-31"), noInvalidDate: true }).map((date) => date.toISOString().slice(0, 10));
    await fc.assert(
      fc.property(fc.dictionary(goodDay, fc.double({ min: 0, max: 100, noNaN: true })), fc.dictionary(fc.string({ maxLength: 12 }), fc.anything()), (good, junk) => {
        const healed = healSpendLedger({ days: { ...junk, ...good } });
        for (const [key, value] of Object.entries(good)) expect(healed.days[key]).toBe(value);
      }),
      RUNS,
    );
  });
});
