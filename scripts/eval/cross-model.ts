/**
 * Cross-model read over two summary or baseline objects: per-case pass
 * rates side by side, with the cases where the models disagree called
 * out. Pure formatting over parsed JSON; the CLI in eval-matrix.ts does
 * the file I/O.
 */

export interface CrossModelRow {
  id: string;
  basePassRate?: number;
  candidatePassRate?: number;
  /** candidate - base, when both sides recorded a rate. */
  diff?: number;
  flag: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function passRateOf(entry: Record<string, unknown>): number | undefined {
  // Nothing executed is missing data, not a 0% model failure.
  if (entry["executed"] === 0) return undefined;
  if (typeof entry["passRate"] === "number" && Number.isFinite(entry["passRate"])) return entry["passRate"];
  const passed = entry["passed"];
  const executed = entry["executed"];
  if (typeof passed === "number" && typeof executed === "number" && executed > 0) return passed / executed;
  return undefined;
}

function ratesByCase(input: unknown): Map<string, number | undefined> {
  const rates = new Map<string, number | undefined>();
  if (!isRecord(input) || !Array.isArray(input["cases"])) return rates;
  for (const entry of input["cases"]) {
    // First occurrence wins; the CLI rejects duplicates outright.
    if (isRecord(entry) && typeof entry["id"] === "string" && !rates.has(entry["id"])) {
      rates.set(entry["id"], passRateOf(entry));
    }
  }
  return rates;
}

export function crossModelRows(base: unknown, candidate: unknown): CrossModelRow[] {
  const baseRates = ratesByCase(base);
  const candidateRates = ratesByCase(candidate);
  const ids = [...new Set([...baseRates.keys(), ...candidateRates.keys()])].sort((a, b) => a.localeCompare(b));
  return ids.map((id) => {
    const basePassRate = baseRates.get(id);
    const candidatePassRate = candidateRates.get(id);
    const diff =
      basePassRate !== undefined && candidatePassRate !== undefined ? candidatePassRate - basePassRate : undefined;
    let flag = "similar";
    if (diff === undefined) flag = "one-sided";
    else if (Math.abs(diff) >= 0.4) flag = "disagrees";
    else if (basePassRate !== undefined && candidatePassRate !== undefined && basePassRate >= 0.99 && candidatePassRate >= 0.99)
      flag = "both saturated";
    else if (basePassRate !== undefined && candidatePassRate !== undefined && basePassRate <= 0.2 && candidatePassRate <= 0.2)
      flag = "both fail";
    return { id, basePassRate, candidatePassRate, diff, flag };
  });
}

function pct(rate: number | undefined): string {
  return rate === undefined ? "(missing)" : `${Math.round(rate * 100)}%`;
}

export function formatCrossModel(base: unknown, candidate: unknown): string {
  const rows = crossModelRows(base, candidate);
  const lines = [
    "# Cross-model comparison",
    "",
    "| Case | Base pass@1 | Candidate pass@1 | Diff | Flag |",
    "|---|---|---|---|---|",
    ...rows.map(
      (row) =>
        `| ${row.id} | ${pct(row.basePassRate)} | ${pct(row.candidatePassRate)} | ${
          row.diff === undefined ? "(missing)" : `${row.diff > 0 ? "+" : ""}${Math.round(row.diff * 100)} pp`
        } | ${row.flag} |`,
    ),
    "",
    `Disagreements: ${rows.filter((row) => row.flag === "disagrees").length}; both saturated: ${
      rows.filter((row) => row.flag === "both saturated").length
    }; both fail: ${rows.filter((row) => row.flag === "both fail").length}.`,
  ];
  return `${lines.join("\n")}\n`;
}
