import { readFile } from "node:fs/promises";
import process from "node:process";
import { formatGateRows, gateRows, poolCases, safetyRepeats } from "./eval/pool";

/** Usage: npm run eval:pool -- <baseline.json> <summary1.json> [summary2.json ...] */
async function main(): Promise<void> {
  const [baselinePath, ...summaryPaths] = process.argv.slice(2);
  if (!baselinePath || summaryPaths.length === 0) {
    throw new Error("Usage: npm run eval:pool -- <baseline.json> <summary1.json> [summary2.json ...]");
  }
  const read = async (file: string): Promise<unknown> => JSON.parse(await readFile(file, "utf8")) as unknown;
  const baseline = await read(baselinePath);
  const summaries = await Promise.all(summaryPaths.map(read));
  process.stdout.write(formatGateRows(gateRows(baseline, poolCases(summaries)), safetyRepeats(summaries)));
}

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
