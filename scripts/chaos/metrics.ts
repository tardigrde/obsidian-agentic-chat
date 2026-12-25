/** The scoreboard of one chaos run: how fast it was, how much it reached, and what each kind of check found. */

export type RunMetrics = {
  steps: number;
  failedSteps: number;
  seconds: number;
  stepsPerMinute: number;
  /** Where the time went. */
  modelSeconds: number;
  appSeconds: number;
  modelCalls: number;
  stepsPerModelCall: number;
  /** Different plugin controls on the screen, and those the run used. */
  controlsSeen: number;
  controlsUsed: number;
  commandsUsed: string[];
  slashUsed: string[];
  /** Functions of `src/` that ran after the chat opened. Undefined when coverage could not be read. */
  code?: { run: number; total: number; least: Array<{ file: string; run: number; total: number }>; curve: Array<{ step: number; run: number }> };
  /** Findings per source: `oracle:<name>` or `explorer`. */
  findings: Record<string, number>;
};

export const percent = (part: number, whole: number): string => `${whole > 0 ? Math.round((part / whole) * 1000) / 10 : 0}%`;

/** The last two samples added almost no new code, so the run should go somewhere else. */
export function coverageStalled(curve: ReadonlyArray<{ step: number; run: number }>): boolean {
  if (curve.length < 3) return false;
  const [before, , last] = curve.slice(-3);
  return last.run - before.run < Math.max(8, before.run * 0.01);
}

/** The table at the top of `report.md`. */
export function scoreboard(metrics: RunMetrics): string {
  const findings = Object.entries(metrics.findings).map(([source, count]) => `${source} ${count}`);
  const rows: Array<[string, string]> = [
    ["steps", `${metrics.steps} (${metrics.failedSteps} failed)`],
    ["speed", `${metrics.stepsPerMinute} steps a minute`],
    ["time", `${Math.round(metrics.seconds)}s: model ${Math.round(metrics.modelSeconds)}s, app ${Math.round(metrics.appSeconds)}s`],
    ["model calls", `${metrics.modelCalls} (${metrics.stepsPerModelCall} steps per call)`],
    ["plugin controls used", `${metrics.controlsUsed} of ${metrics.controlsSeen} seen`],
    ["commands used", `${metrics.commandsUsed.length} palette, ${metrics.slashUsed.length} slash`],
    ["code reached", metrics.code ? `${metrics.code.run} of ${metrics.code.total} functions in src/ (${percent(metrics.code.run, metrics.code.total)})` : "not measured"],
    ["findings", findings.join(", ") || "none"],
  ];
  const least = metrics.code?.least ?? [];
  return [
    "| metric | value |",
    "|---|---|",
    ...rows.map(([name, value]) => `| ${name} | ${value} |`),
    ...(least.length > 0 ? ["", "Least reached files:", ...least.map((row) => `- \`${row.file}\`: ${row.run} of ${row.total} functions`)] : []),
  ].join("\n");
}
