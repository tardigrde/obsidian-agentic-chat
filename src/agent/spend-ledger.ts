// The spend ledger: what the plugin has spent across ALL conversations, kept in
// per-day buckets (UTC date -> USD). It survives deleting a conversation, and the
// buckets let a later version cap a rolling window (day, week, month) without a
// data change. Today the only window is "all time": the sum of every bucket.

import { defineOwnValue, isRecord, unknownKeys } from "../utils/records";

export interface SpendLedger {
  /** UTC date `YYYY-MM-DD` -> USD spent that day. */
  days: Record<string, number>;
}

/** The spend window a cap applies to. Only `all` is used today; `days` is for rolling windows later. */
export type SpendWindow = { kind: "all" } | { kind: "days"; days: number };

export const ALL_TIME: SpendWindow = { kind: "all" };

const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

export function emptySpendLedger(): SpendLedger {
  return { days: {} };
}

/** Keep well-formed buckets and sibling keys this build does not know (future versions). */
export function healSpendLedger(raw: unknown): SpendLedger {
  const source = isRecord(raw) ? raw : {};
  const days: Record<string, number> = {};
  const stored = source.days;
  if (isRecord(stored)) {
    for (const [key, value] of Object.entries(stored)) {
      if (DAY_KEY.test(key) && typeof value === "number" && Number.isFinite(value) && value >= 0) defineOwnValue(days, key, value);
    }
  }
  const ledger: SpendLedger = { days };
  for (const [key, value] of Object.entries(unknownKeys(source, new Set(["days"])))) {
    defineOwnValue(ledger as unknown as Record<string, unknown>, key, value);
  }
  return ledger;
}

export function spendDayKey(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/** Add one model call's cost to today's bucket. Returns whether the ledger changed. */
export function recordSpend(ledger: SpendLedger, usd: number, now: Date = new Date()): boolean {
  if (!Number.isFinite(usd) || usd <= 0) return false;
  const key = spendDayKey(now);
  ledger.days[key] = (ledger.days[key] ?? 0) + usd;
  return true;
}

/** Total spent inside the window. */
export function ledgerSpent(ledger: SpendLedger, window: SpendWindow = ALL_TIME, now: Date = new Date()): number {
  let total = 0;
  const earliest = window.kind === "days" ? Date.parse(spendDayKey(now)) - (window.days - 1) * DAY_MS : undefined;
  for (const [key, usd] of Object.entries(ledger.days)) {
    if (earliest !== undefined && Date.parse(key) < earliest) continue;
    total += usd;
  }
  return total;
}
