import { describe, expect, it } from "vitest";
import { emptySpendLedger, healSpendLedger, ledgerSpent, recordSpend, spendDayKey } from "../../../src/agent/spend-ledger";

const DAY = new Date("2026-12-04T10:00:00Z");

describe("spend ledger", () => {
  it("adds each call to today's bucket and totals all time", () => {
    const ledger = emptySpendLedger();
    expect(recordSpend(ledger, 0.5, DAY)).toBe(true);
    expect(recordSpend(ledger, 0.25, DAY)).toBe(true);
    expect(recordSpend(ledger, 1, new Date("2026-12-03T10:00:00Z"))).toBe(true);
    expect(ledger.days).toEqual({ "2026-12-04": 0.75, "2026-12-03": 1 });
    expect(ledgerSpent(ledger, { kind: "all" }, DAY)).toBeCloseTo(1.75, 6);
  });

  it("ignores free, negative and non-finite amounts", () => {
    const ledger = emptySpendLedger();
    for (const usd of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) expect(recordSpend(ledger, usd, DAY)).toBe(false);
    expect(ledger.days).toEqual({});
  });

  it("can total a rolling window later, from the same buckets", () => {
    const ledger = { days: { "2026-12-04": 1, "2026-12-03": 2, "2026-11-20": 4 } };
    expect(ledgerSpent(ledger, { kind: "days", days: 1 }, DAY)).toBe(1);
    expect(ledgerSpent(ledger, { kind: "days", days: 2 }, DAY)).toBe(3);
    expect(ledgerSpent(ledger, { kind: "days", days: 30 }, DAY)).toBe(7);
    expect(spendDayKey(DAY)).toBe("2026-12-04");
  });

  it("heals a stored ledger: keeps good buckets, drops bad keys and amounts, accepts junk", () => {
    expect(healSpendLedger({ days: { "2026-12-04": 2, nope: 3, "2026-12-03": -1, "2026-12-02": "x" } })).toEqual({ days: { "2026-12-04": 2 } });
    expect(healSpendLedger("broken")).toEqual({ days: {} });
    expect(healSpendLedger({ days: [1, 2] })).toEqual({ days: {} });
  });
});
