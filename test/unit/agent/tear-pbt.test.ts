import { expect } from "vitest";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/vitest";
import { emptySpendLedger, ledgerSpent, recordSpend } from "../../../src/agent/spend-ledger";

/**
 * Trial (draft PR): one fast-check rule from properties.test.ts in this
 * folder, re-expressed with @anomaly/tear/pbt to compare ergonomics,
 * shrinking and replay tokens. The fast-check version stays in place
 * until the trial is judged; this file duplicates its coverage on purpose.
 *
 * Rule: the ledger total equals the sum of the valid amounts, however
 * they fall across days.
 */

const amount = gen.oneOf(
  gen.float64({ min: 0, max: 50 }),
  gen.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, 0),
);
const day = gen.date({ min: new Date("2026-01-01"), max: new Date("2027-12-31") });

propTest(
  "spend ledger (tear pbt trial): total equals the sum of valid amounts",
  property(gen.array(gen.tuple(amount, day), { maxLength: 40 }), (calls, cx) => {
    const ledger = emptySpendLedger();
    for (const [usd, when] of calls) recordSpend(ledger, usd, when);
    const expected = calls
      .map(([usd]) => usd)
      .filter((usd) => Number.isFinite(usd) && usd > 0)
      .reduce((sum, value) => sum + value, 0);
    cx.collect(calls.length === 0 ? "empty" : "non-empty");
    expect(ledgerSpent(ledger)).toBeCloseTo(expected, 6);
  }),
);
