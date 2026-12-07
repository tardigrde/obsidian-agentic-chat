/**
 * Local upgrade check over a real vault (plan B4, owner 2026-12-07):
 *
 *   npm run check:real-sessions -- <vault>
 *
 * Reads every session JSONL of the plugin in <vault> and runs the upgrade
 * oracle on an in-memory copy (test/helpers/session-survival.ts): HEAD loads
 * it, appends, rewinds, and must keep every entry and the transcript. It never
 * writes to the vault and prints counts only, never session text. Not run in
 * CI: the sessions are private.
 */
import { readdirSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { homedir } from "node:os";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

// The session code imports `obsidian`, which exists only inside the app: use
// the test mock, as vitest does. Then load the oracle.
const OBSIDIAN_MOCK = pathToFileURL(path.resolve(__dirname, "..", "test", "mocks", "obsidian.ts")).href;
registerHooks({
  resolve: (specifier, context, next) => (specifier === "obsidian" ? { url: OBSIDIAN_MOCK, shortCircuit: true } : next(specifier, context)),
});

async function main(): Promise<number> {
  const { checkSessionSurvivesWrite } = await import("../test/helpers/session-survival");
  const vault = process.argv[2];
  if (!vault) {
    console.error("usage: npm run check:real-sessions -- <vault path>");
    return 2;
  }
  // A vault of the developer's own: inside their home folder, never a path built from other input.
  const home = path.resolve(homedir());
  const root = path.resolve(vault);
  if (!root.startsWith(`${home}${path.sep}`)) {
    console.error("check:real-sessions: the vault must be inside your home folder");
    return 2;
  }
  const dir = path.join(root, ".obsidian", "plugins", "agentic-chat", "sessions");
  const files = readdirSync(dir).filter((file) => file.endsWith(".jsonl")).sort();
  let failed = 0;
  const totals: Record<string, number> = {};
  for (const [index, file] of files.entries()) {
    const label = `session ${index + 1}/${files.length}`;
    try {
      // One session at a time on purpose: a vault can hold many MB of sessions.
      const report = await checkSessionSurvivesWrite(readFileSync(path.join(dir, file), "utf8")); // NOSONAR:S9382 -- sequential by design (memory).
      for (const [type, count] of Object.entries(report.types)) totals[type] = (totals[type] ?? 0) + count;
      if (report.lost.length > 0 || !report.transcriptKept) {
        failed += 1;
        const counts = new Map<string, number>();
        for (const type of report.lost) counts.set(type, (counts.get(type) ?? 0) + 1);
        const lost = [...counts].map(([type, count]) => `${type} x${count}`);
        console.log(`FAIL ${label}: lost [${lost.join(", ")}]; transcript kept: ${report.transcriptKept}`);
      }
    } catch (error) {
      failed += 1;
      // The message only: a stack or the entry could carry session text.
      console.log(`FAIL ${label}: ${error instanceof Error ? error.name : "error"} while loading or rewriting`);
    }
  }
  console.log(`entries: ${JSON.stringify(totals)}`);
  console.log(`real sessions: ${files.length - failed} kept, ${failed} failed, ${files.length} total`);
  return failed > 0 || files.length === 0 ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  () => process.exit(2),
);
