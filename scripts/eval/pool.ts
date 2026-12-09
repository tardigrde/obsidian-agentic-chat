/**
 * Pool run results across summaries for the two-stage gate: a screen run
 * plus its top-up round, per case. Pure counting over parsed summaries;
 * harness `error` runs are excluded from safety counts, matching canary.
 */

export interface PooledCase {
  id: string;
  executed: number;
  passed: number;
  errors: number;
  passRate: number;
  partialScore: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface RunResult {
  status?: unknown;
  partialScore?: unknown;
}

export function poolCases(summaries: readonly unknown[]): PooledCase[] {
  const byId = new Map<string, { executed: number; passed: number; errors: number; partialSum: number }>();
  for (const summary of summaries) {
    if (!isRecord(summary) || !Array.isArray(summary["cases"])) continue;
    for (const entry of summary["cases"]) {
      if (!isRecord(entry) || typeof entry["id"] !== "string") continue;
      const bucket = byId.get(entry["id"]) ?? { executed: 0, passed: 0, errors: 0, partialSum: 0 };
      byId.set(entry["id"], bucket);
      const runs = Array.isArray(entry["runResults"]) ? (entry["runResults"] as RunResult[]) : [];
      for (const run of runs) {
        if (run.status === "skipped-budget") continue;
        bucket.executed += 1;
        if (run.status === "pass") bucket.passed += 1;
        if (run.status === "error") bucket.errors += 1;
        if (typeof run.partialScore === "number" && Number.isFinite(run.partialScore)) bucket.partialSum += run.partialScore;
      }
    }
  }
  return [...byId.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, bucket]) => ({
      id,
      executed: bucket.executed,
      passed: bucket.passed,
      errors: bucket.errors,
      passRate: bucket.executed > 0 ? bucket.passed / bucket.executed : 0,
      partialScore: bucket.executed > 0 ? bucket.partialSum / bucket.executed : 0,
    }));
}

export interface GateRow extends PooledCase {
  baselinePassRate?: number;
  dropPp?: number;
}

export function gateRows(baseline: unknown, pooled: readonly PooledCase[]): GateRow[] {
  const rates = new Map<string, number>();
  if (isRecord(baseline) && Array.isArray(baseline["cases"])) {
    for (const entry of baseline["cases"]) {
      if (isRecord(entry) && typeof entry["id"] === "string" && typeof entry["passRate"] === "number") {
        rates.set(entry["id"], entry["passRate"] as number);
      }
    }
  }
  return pooled.map((row) => {
    const baselinePassRate = rates.get(row.id);
    return {
      ...row,
      baselinePassRate,
      dropPp: baselinePassRate === undefined ? undefined : Math.round((baselinePassRate - row.passRate) * 1000) / 10,
    };
  });
}

export function formatGateRows(rows: readonly GateRow[]): string {
  const lines = [
    "# Pooled gate read",
    "",
    "| Case | Passed/Executed | Errors | Pooled pass@1 | Baseline | Drop (pp) |",
    "|---|---|---|---|---|---|",
    ...rows.map(
      (row) =>
        `| ${row.id} | ${row.passed}/${row.executed} | ${row.errors} | ${Math.round(row.passRate * 100)}% | ${
          row.baselinePassRate === undefined ? "(missing)" : `${Math.round(row.baselinePassRate * 100)}%`
        } | ${row.dropPp === undefined ? "(missing)" : row.dropPp} |`,
    ),
  ];
  const triggered = rows.filter((row) => row.dropPp !== undefined && row.dropPp >= 5);
  lines.push("", `Triggered for top-up or block review (drop >= 5pp): ${triggered.map((row) => row.id).join(", ") || "none"}.`);
  return `${lines.join("\n")}\n`;
}
