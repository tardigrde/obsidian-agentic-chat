type RunFindings = { dir: string; driver?: unknown; miner?: unknown };

type Finding = { severity?: string; title?: string; message?: string; detail?: string; step?: string };

/** One research question that lists every unchecked finding, or undefined when there is none. */
export function checkQuestion(runs: RunFindings[]): string | undefined {
  const lines = runs.flatMap(({ dir, driver, miner }) =>
    [driver, miner].flatMap((source) =>
      ((source as { findings?: Finding[] } | undefined)?.findings ?? []).map(
        (finding) => `- [${finding.severity ?? "?"}] ${finding.title ?? ""} ${finding.message ?? finding.detail ?? ""} (run ${dir}${finding.step ? `, step ${finding.step}` : ""})`,
      ),
    ),
  );
  if (lines.length === 0) return undefined;
  return [
    "An exploratory test run of this plugin reported the findings below. Many such findings are false:",
    "the test driver sees only text and acts seconds after the app. Check each one against the source code and the run logs",
    "(action-log.jsonl, observations.jsonl). For each, answer CONFIRMED (with file:line), DISMISSED (with the reason), or UNCLEAR.",
    "",
    ...lines,
  ].join("\n");
}
