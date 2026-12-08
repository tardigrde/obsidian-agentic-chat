import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { type ApprovalPolicy, type ApprovalSettings } from "../../../src/agent/approval";
import { resolveModePolicy, type AgentMode } from "../../../src/agent/modes";
import { emptySpendLedger, healSpendLedger, ledgerSpent, recordSpend } from "../../../src/agent/spend-ledger";
import { parseSessionEntries } from "../../../src/session/jsonl";
import { ObsidianSessionManager, SessionWriteRegistry } from "../../../src/session/session-manager";
import { MUTATING_TOOLS } from "../../../src/tools/tool-contracts";
import { FakeAdapter } from "../../support/fake-adapter";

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
  mutating: policy,
  perTool: fc.dictionary(toolName, policy),
}) as fc.Arbitrary<ApprovalSettings>;

describe("approval: the order of the rules holds for every setting", () => {
  it("YOLO never turns a global mutating deny into allow", () => {
    fc.assert(
      fc.property(approval, toolName, (settings, tool) => {
        const withDeny = { ...settings, mutating: "deny" as const };
        const yolo = resolveModePolicy("yolo", withDeny, tool).policy;
        const safe = resolveModePolicy("safe", withDeny, tool).policy;
        expect(yolo).toBe(safe);
      }),
      RUNS,
    );
  });

  it("a per-tool setting always wins, in both modes", () => {
    fc.assert(
      fc.property(approval, toolName, policy, mode, (settings, tool, chosen, selected) => {
        const set = { ...settings, perTool: { ...settings.perTool, [tool]: chosen } };
        expect(resolveModePolicy(selected, set, tool).policy).toBe(chosen);
      }),
      RUNS,
    );
  });

  it("YOLO only changes a mutating ask, and only to allow", () => {
    fc.assert(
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

  it("a tool that does not change the vault is never asked or denied without a per-tool setting", () => {
    fc.assert(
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

  it("the total never goes down, and is never NaN or infinite, whatever is recorded", () => {
    fc.assert(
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

  it("the total equals the sum of the valid amounts, however they fall across days", () => {
    fc.assert(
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

  it("a stored ledger with junk heals to finite, non-negative buckets and keeps the good ones", () => {
    fc.assert(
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

  it("a stored ledger keeps every good bucket exactly, whatever junk sits beside it", () => {
    const goodDay = fc.date({ min: new Date("2026-01-01"), max: new Date("2027-12-31"), noInvalidDate: true }).map((date) => date.toISOString().slice(0, 10));
    fc.assert(
      fc.property(fc.dictionary(goodDay, fc.double({ min: 0, max: 100, noNaN: true })), fc.dictionary(fc.string({ maxLength: 12 }), fc.anything()), (good, junk) => {
        const healed = healSpendLedger({ days: { ...junk, ...good } });
        for (const [key, value] of Object.entries(good)) expect(healed.days[key]).toBe(value);
      }),
      RUNS,
    );
  });
});

describe("session: a rewrite keeps every entry that is not transcript", () => {
  const SIDE = ["file_checkpoint", "diagnostics", "future_entry"] as const;
  const user = (text: string): AgentMessage => ({ role: "user", content: [{ type: "text", text }], timestamp: 1 }) as AgentMessage;
  const DEFAULTS = { provider: "openrouter", modelId: "x/y", thinkingLevel: "off" as const };
  // A script of steps: add a message, add a side entry, rewrite to the first k messages, or reload.
  const step = fc.oneof(
    fc.record({ op: fc.constant("message" as const), text: fc.string({ minLength: 1, maxLength: 8 }) }),
    fc.record({ op: fc.constant("side" as const), kind: fc.constantFrom(...SIDE) }),
    fc.record({ op: fc.constant("rewrite" as const), keep: fc.nat(5) }),
    fc.record({ op: fc.constant("reload" as const) }),
  );

  it("after any mix of appends, rewrites, and reloads, every side entry is still in the file exactly once", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(step, { maxLength: 14 }), async (script) => {
        const adapter = new FakeAdapter();
        const sm = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:prop", new SessionWriteRegistry());
        const info = await sm.createSession(DEFAULTS);
        const messages: string[] = [];
        let sideCount = 0;
        for (const item of script) {
          if (item.op === "message") {
            messages.push(item.text);
            await sm.appendMessage(user(item.text));
          } else if (item.op === "side") {
            sideCount += 1;
            if (item.kind === "file_checkpoint") {
              await sm.appendFileCheckpoint({ version: 1, id: `cp-${sideCount}`, toolCallId: `c${sideCount}`, toolName: "write", createdAt: "2026-12-08T10:00:00.000Z", entries: [{ kind: "content", path: "A.md", before: `body-${sideCount}` }] });
            } else if (item.kind === "diagnostics") {
              await sm.appendDiagnostics({ code: `d-${sideCount}`, count: sideCount });
            } else {
              const lines = (adapter.files.get(info.path) ?? "").trimEnd().split("\n");
              const leaf = (JSON.parse(lines.at(-1) ?? "{}") as { id: string }).id;
              lines.push(JSON.stringify({ type: "future_entry", id: `fe-${sideCount}`, parentId: leaf, timestamp: "2026-12-08T10:00:00.000Z", payload: { n: sideCount } }));
              adapter.files.set(info.path, `${lines.join("\n")}\n`);
              await sm.loadSession(info.path);
            }
          } else if (item.op === "rewrite") {
            const keep = messages.slice(Math.max(0, messages.length - item.keep));
            await sm.rewriteMessages(keep.map(user));
            messages.splice(0, messages.length, ...keep);
          } else {
            await sm.loadSession(info.path);
          }
          const side = parseSessionEntries(adapter.files.get(info.path) ?? "").filter((entry) => (SIDE as readonly string[]).includes(entry.type));
          expect(side).toHaveLength(sideCount);
          expect(new Set(side.map((entry) => entry.id)).size).toBe(side.length);
        }
      }),
      { numRuns: 60, seed: RUNS.seed },
    );
  });
});
