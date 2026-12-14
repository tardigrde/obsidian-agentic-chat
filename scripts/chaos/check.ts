/**
 * Checks the findings of one or more runs against the code (H18):
 *   npm run chaos:check -- <run folder...>
 * A read-only research worker marks each one; only confirmed ones become work.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { checkQuestion } from "./check-question";

const runs = process.argv.slice(2).map((dir) => path.resolve(dir));
const read = (file: string): unknown => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined);
const question = checkQuestion(
  runs.map((dir) => ({
    dir,
    driver: read(path.join(dir, "driver-result.json")),
    miner: read(path.join(dir, "miner-report.json")),
  })),
);
if (!question) {
  process.stdout.write("[chaos:check] no findings to check\n");
} else {
  const name = `chaos-check-${Date.now()}`;
  const result = spawnSync("bash", ["scripts/delegate.sh", "research", name, question], { stdio: "inherit" }); // NOSONAR:S4036 -- the repo's own delegate script.
  process.exitCode = result.status ?? 1;
}
