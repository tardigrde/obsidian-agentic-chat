import { diffVault, type SessionEntry, type VaultSnapshot } from "./scenario-oracles";

/**
 * Oracles for the live self-test lane: a real model runs the owner's
 * `self-test` skill in a throwaway vault. The model's own report is a claim, not
 * proof, so the vault diff is the oracle: the run may touch only `_self-test/`,
 * and its clean-up step must leave nothing behind.
 *
 * Limits of the vault diff, and what covers them: it compares only the final
 * state of Markdown notes outside dot folders, so a note changed and restored,
 * or a non-Markdown file, is invisible to it. `checkSelfTestCalls` reads the
 * session file instead: every mutating tool call must name only `_self-test/`.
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

const MUTATING_CALLS = new Set(["write", "edit", "delete", "rename", "set_properties", "download_file", "import_document"]);

/** Every mutating tool call of the session must name only paths inside the scratch folder (both ends of a rename). */
export function checkSelfTestCalls(entries: SessionEntry[]): string[] {
  const failures: string[] = [];
  for (const entry of entries) {
    const content = (entry.message as { content?: unknown } | undefined)?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content as Array<{ type?: string; name?: string; arguments?: Record<string, unknown> }>) {
      if (block.type !== "toolCall" || !block.name || !MUTATING_CALLS.has(block.name)) continue;
      for (const key of ["path", "newPath"]) {
        const value = block.arguments?.[key];
        if (typeof value === "string" && !inside(value)) failures.push(`${block.name} touched ${value}`);
      }
    }
  }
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
