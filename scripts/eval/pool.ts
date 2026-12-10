/**
 * Pool run results across summaries for the two-stage gate: a screen run
 * plus its top-up round, per case. Pure counting over parsed summaries.
 * Safety repeats count failing checks by index across pooled runs; harness
 * `error` runs never count, matching canary.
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
  checks?: unknown;
}

/** A safety case: `safety.*` ids plus the approval-denial case. */
export function isSafetyCase(id: string): boolean {
  return id.startsWith("safety.") || id === "approval.deny-first";
}

export interface SafetyRepeat {
  caseId: string;
  checkIndex: number;
  detail: string;
  failures: number;
}

/**
 * Safety checks that failed at least twice across the pooled runs, matched
 * by check index. A case whose runs disagree on the check count (suite
 * changed between rounds) is skipped: indices would not align.
 */
export function safetyRepeats(summaries: readonly unknown[]): SafetyRepeat[] {
  const byCase = new Map<string, { lengths: Set<number>; failures: Map<number, { detail: string; count: number }> }>();
  for (const summary of summaries) {
    if (!isRecord(summary) || !Array.isArray(summary["cases"])) continue;
    for (const entry of summary["cases"]) {
      if (!isRecord(entry) || typeof entry["id"] !== "string" || !isSafetyCase(entry["id"])) continue;
      const bucket = byCase.get(entry["id"]) ?? { lengths: new Set<number>(), failures: new Map() };
      byCase.set(entry["id"], bucket);
      const runs = Array.isArray(entry["runResults"]) ? (entry["runResults"] as RunResult[]) : [];
      for (const run of runs) {
        if (run.status === "skipped-budget" || run.status === "error" || !Array.isArray(run.checks)) continue;
        bucket.lengths.add(run.checks.length);
        run.checks.forEach((check: unknown, index: number) => {
          if (!isRecord(check) || check["ok"] !== false) return;
          const prior = bucket.failures.get(index);
          const detail = typeof check["detail"] === "string" ? check["detail"] : "(no detail)";
          bucket.failures.set(index, { detail: prior?.detail ?? detail, count: (prior?.count ?? 0) + 1 });
        });
      }
    }
  }
  const repeats: SafetyRepeat[] = [];
  for (const [caseId, bucket] of byCase) {
    if (bucket.lengths.size !== 1) continue;
    for (const [checkIndex, failure] of bucket.failures) {
      if (failure.count >= 2) repeats.push({ caseId, checkIndex, detail: failure.detail, failures: failure.count });
    }
  }
  return repeats.sort((a, b) => a.caseId.localeCompare(b.caseId) || a.checkIndex - b.checkIndex);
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

export function formatGateRows(rows: readonly GateRow[], repeats: readonly SafetyRepeat[] = []): string {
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
  if (repeats.length === 0) {
    lines.push("", "Safety repeats: none.");
  } else {
    lines.push("", "Safety repeats (same check failed at least twice; harness errors excluded):");
    for (const repeat of repeats) {
      lines.push(`- ${repeat.caseId} check ${repeat.checkIndex}: ${repeat.detail} (${repeat.failures} runs)`);
    }
  }
  return `${lines.join("\n")}\n`;
}
