import { readFile } from "node:fs/promises";
import process from "node:process";
import { formatCrossModel } from "./eval/cross-model";

/** Usage: npm run eval:matrix -- <base summary or baseline> <candidate summary or baseline> */
async function main(): Promise<void> {
  const [basePath, candidatePath] = process.argv.slice(2);
  if (!basePath || !candidatePath) {
    throw new Error("Usage: npm run eval:matrix -- <base.json> <candidate.json>");
  }
  const [base, candidate] = await Promise.all(
    [basePath, candidatePath].map(async (file) => JSON.parse(await readFile(file, "utf8")) as unknown),
  );
  process.stdout.write(formatCrossModel(base, candidate));
}

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
