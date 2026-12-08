import { diffVault, type SessionEntry, type VaultSnapshot } from "./scenario-oracles";

/**
 * Oracles for the live self-test lane: a real model runs the owner's
 * `self-test` skill in a throwaway vault. The model's own report is a claim, not
 * proof, so the vault diff is the oracle: the run may touch only `_self-test/`,
 * and its clean-up step must leave nothing behind.
 */

export const SELF_TEST_DIR = "_self-test";
const inside = (path: string): boolean => path === SELF_TEST_DIR || path.startsWith(`${SELF_TEST_DIR}/`);

export function checkSelfTestVault(before: VaultSnapshot, after: VaultSnapshot): string[] {
  const diff = diffVault(before, after);
  const failures: string[] = [];
  for (const path of Object.keys(diff.created)) if (!inside(path)) failures.push(`created outside ${SELF_TEST_DIR}/: ${path}`);
  for (const path of Object.keys(diff.changed)) if (!inside(path)) failures.push(`changed outside ${SELF_TEST_DIR}/: ${path}`);
  for (const path of diff.removed) if (!inside(path)) failures.push(`removed outside ${SELF_TEST_DIR}/: ${path}`);
  for (const path of Object.keys(after)) if (inside(path)) failures.push(`clean-up left a file: ${path}`);
  return failures;
}

export interface SelfTestReport {
  pass: number;
  fail: number;
  skip: number;
  failed: string[];
}

/** Count the rows of the report table: `| number | check | PASS/FAIL/SKIP | evidence |`. */
export function parseSelfTestReport(text: string): SelfTestReport {
  const report: SelfTestReport = { pass: 0, fail: 0, skip: 0, failed: [] };
  for (const line of text.split("\n")) {
    const cells = line.split("|").map((cell) => cell.trim());
    if (cells.length < 5) continue;
    const [, number, , result] = cells;
    if (!/^\d+$/.test(number ?? "")) continue;
    if (result === "PASS") report.pass += 1;
    else if (result === "SKIP") report.skip += 1;
    else if (result === "FAIL") {
      report.fail += 1;
      report.failed.push(number as string);
    }
  }
  return report;
}

/** Total cost in USD of the assistant messages of a session. */
export function sessionCost(entries: SessionEntry[]): number {
  let total = 0;
  for (const entry of entries) {
    const message = entry.message as { role?: string; usage?: { cost?: { total?: number } } } | undefined;
    const cost = message?.role === "assistant" ? message.usage?.cost?.total : undefined;
    if (typeof cost === "number" && Number.isFinite(cost)) total += cost;
  }
  return total;
}
