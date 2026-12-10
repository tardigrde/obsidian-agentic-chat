import { readFile } from "node:fs/promises";
import process from "node:process";
import { formatCrossModel } from "./eval/cross-model";

/** Usage: npm run eval:matrix -- <base summary or baseline> <candidate summary or baseline> */
function casesOf(input: unknown, label: string): Array<Record<string, unknown>> {
  const cases = (input as { cases?: unknown })?.cases;
  if (!Array.isArray(cases) || cases.length === 0) {
    throw new Error(`${label} has no cases array; pass two summary.json or baseline files.`);
  }
  const seen = new Set<string>();
  for (const entry of cases) {
    const id = (entry as { id?: unknown })?.id;
    if (typeof id === "string") {
      if (seen.has(id)) throw new Error(`${label} repeats case id ${id}.`);
      seen.add(id);
    }
  }
  return cases as Array<Record<string, unknown>>;
}

function labelOf(input: unknown): string {
  const doc = input as { suite?: unknown; model?: unknown };
  const suite = typeof doc.suite === "string" ? doc.suite : (doc.suite as { name?: string } | undefined)?.name;
  return [suite, typeof doc.model === "string" ? doc.model : undefined].filter(Boolean).join(" / ") || "(unknown)";
}

async function main(): Promise<void> {
  const [basePath, candidatePath] = process.argv.slice(2);
  if (!basePath || !candidatePath) {
    throw new Error("Usage: npm run eval:matrix -- <base.json> <candidate.json>");
  }
  const [base, candidate] = await Promise.all(
    [basePath, candidatePath].map(async (file) => JSON.parse(await readFile(file, "utf8")) as unknown),
  );
  casesOf(base, "base");
  casesOf(candidate, "candidate");
  const baseLabel = labelOf(base);
  const candidateLabel = labelOf(candidate);
  if (baseLabel !== candidateLabel) {
    process.stderr.write(`warning: comparing different instruments: ${baseLabel} vs ${candidateLabel}\n`);
  }
  process.stdout.write(formatCrossModel(base, candidate));
}

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
