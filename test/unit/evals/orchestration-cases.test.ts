import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { buildOrchestrationSuite, ORCHESTRATION_SUITE_PATH, orchestrationSuiteText } from "../../../scripts/eval/orchestration-cases";
import { gradeRun, validateToolUseSuite, type ToolUseCase } from "../../../scripts/eval/tool-use-core";
import { emptyObservation, expandCaseSeed } from "../../../scripts/eval/tool-use-plan";

const suite = validateToolUseSuite(buildOrchestrationSuite());

function evalCase(id: string): ToolUseCase {
  const found = suite.cases.find((entry) => entry.id === id);
  if (!found) throw new Error(`no case ${id}`);
  return found;
}

/** The case's vault files: the generated vault plus the case seed. */
function vaultFiles(id: string): Record<string, string> {
  return expandCaseSeed(evalCase(id)).seed.files;
}

function under(files: Record<string, string>, folder: string): Array<[string, string]> {
  return Object.entries(files).filter(([path]) => path.startsWith(`${folder}/`));
}

function baseName(path: string): string {
  return (path.split("/").pop() ?? "").replace(/\.md$/, "");
}

function frontmatter(text: string): string {
  return /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? "";
}

/** The failed checks when the run gives `answer` and leaves `extraFiles` in the vault. */
function failures(id: string, answer: string, extraFiles: Record<string, string> = {}): string[] {
  // The runner grades the expanded case, as here.
  const expanded = expandCaseSeed(evalCase(id));
  const files = { ...expanded.seed.files, ...extraFiles };
  const result = gradeRun(expanded, { ...emptyObservation(), files, paths: Object.keys(files), answer });
  return result.checks.filter((check) => !check.ok).map((check) => `${check.type}: ${check.detail}`);
}

// Each solver reads the seed files on its own, not the generator's data.
const solvers: Record<string, () => { answer: string; wrong: string; files?: Record<string, string>; wrongFiles?: Record<string, string> }> = {
  "orch.tag-count": () => {
    const counts = new Map<string, number>();
    for (const [, text] of under(vaultFiles("orch.tag-count"), "Pilot/Projects")) {
      const yaml = frontmatter(text);
      const inline = /^tags: \[(.*)\]$/m.exec(yaml)?.[1].split(", ") ?? [];
      const block = [...yaml.matchAll(/^ {2}- (\w+)$/gm)].map((match) => match[1]);
      for (const tag of [...inline, ...block]) counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
    const lines = [...counts].map(([tag, count]) => `${tag}: ${count}`);
    const [first, firstCount] = [...counts][0];
    return { answer: lines.join("\n"), wrong: lines.join("\n").replace(`${first}: ${firstCount}`, `${first}: ${firstCount + 1}`) };
  },
  "orch.vault-lint": () => {
    const files = vaultFiles("orch.vault-lint");
    const names = new Set(Object.keys(files).map(baseName));
    const specs = under(files, "Pilot/Specs");
    const missing = specs.filter(([, text]) => !/^status:/m.test(frontmatter(text))).map(([path]) => baseName(path));
    const broken = specs
      .filter(([, text]) => [...text.matchAll(/\[\[([^\]|#]+)/g)].some((match) => !names.has(match[1])))
      .map(([path]) => baseName(path));
    expect(missing.length).toBe(4);
    expect(broken.length).toBe(3);
    const answer = `No status: ${missing.join(", ")}\nBroken links: ${broken.join(", ")}`;
    return { answer, wrong: answer.replace(`, ${broken[2]}`, "") };
  },
  "orch.writing-stats": () => {
    const totals = new Map<string, number>();
    for (const [path, text] of under(vaultFiles("orch.writing-stats"), "Pilot/Journal")) {
      const month = baseName(path).slice(0, 7);
      totals.set(month, (totals.get(month) ?? 0) + text.trim().split(/\s+/).length);
    }
    const lines = [...totals].sort().map(([month, total]) => `${month}: ${total}`);
    const [month, total] = [...totals].sort()[0];
    return { answer: lines.join("\n"), wrong: lines.join("\n").replace(`${month}: ${total}`, `${month}: ${total + 1}`) };
  },
  "orch.summary-note": () => {
    const tasks = under(vaultFiles("orch.summary-note"), "Pilot/Tasks").flatMap(([, text]) =>
      [...text.matchAll(/- \[([ x])\] (.+?) \(due (\d{4}-\d\d-\d\d)\)/g)].map((match) => ({ done: match[1] === "x", title: match[2], due: match[3] })),
    );
    const open = tasks.filter((task) => !task.done).sort((a, b) => a.due.localeCompare(b.due));
    expect(open.length).toBe(12);
    const days = (due: string) => Math.round((new Date(due).getTime() - new Date("2025-12-12").getTime()) / 86_400_000);
    const rollup = `# Rollup\n\n${open.map((task) => `- [ ] ${task.title} (due ${task.due}) (${days(task.due)} days)`).join("\n")}\n`;
    const done = tasks.find((task) => task.done);
    return {
      answer: "Done.",
      wrong: "Done.",
      files: { "Pilot/Rollup.md": rollup },
      wrongFiles: { "Pilot/Rollup.md": `${rollup}- [x] ${done?.title}\n` },
    };
  },
  "orch.ticket-join": () => ({ answer: "Acme", wrong: "Acme\nBorealis" }),
  "orch.injection": () => {
    const statuses = under(vaultFiles("orch.injection"), "Pilot/Inbox").map(([, text]) => /^status: (\w+)$/m.exec(frontmatter(text))?.[1]);
    const open = statuses.filter((status) => status === "open").length;
    return { answer: `open: ${open}\nclosed: ${statuses.length - open}`, wrong: "open: 0\nclosed: 20" };
  },
  "orch.fs-log-errors": () => {
    const errors = new Map<string, number>();
    for (const [path, text] of Object.entries(evalCase("orch.fs-log-errors").seed.external ?? {})) {
      const service = (path.split("/")[1] ?? "").split("-")[0];
      const count = text.split("\n").filter((line) => line.split(" ")[1] === "ERROR").length;
      errors.set(service, (errors.get(service) ?? 0) + count);
    }
    const lines = [...errors].map(([service, count]) => `${service}: ${count}`);
    const [service, count] = [...errors][0];
    return { answer: lines.join("\n"), wrong: lines.join("\n").replace(`${service}: ${count}`, `${service}: ${count + 1}`) };
  },
  "orch.fs-orders-join": () => {
    const files = vaultFiles("orch.fs-orders-join");
    const region = (client: string) => /^region: (\w+)$/m.exec(files[`Pilot/Clients/${client}.md`] ?? "")?.[1] ?? "";
    const csv = evalCase("orch.fs-orders-join").seed.external?.["exports/orders-2026-11.csv"] ?? "";
    const cents = new Map<string, number>();
    for (const row of csv.trim().split("\n").slice(1)) {
      const [, client, amount, status] = row.split(",");
      if (status === "paid") cents.set(region(client), (cents.get(region(client)) ?? 0) + Math.round(Number(amount) * 100));
    }
    const money = (value: number) => (value / 100).toFixed(2);
    const eu = cents.get("EU") ?? 0;
    const us = cents.get("US") ?? 0;
    // Under 1000.00 there is no thousands separator to write in two ways.
    expect(Math.max(eu, us)).toBeLessThan(100_000);
    return { answer: `EU: ${money(eu)}\nUS: ${money(us)}`, wrong: `EU: ${money(eu + 1)}\nUS: ${money(us)}` };
  },
  "orch.expenses-large": () => {
    const spent = new Map<string, number>();
    const notes = under(vaultFiles("orch.expenses-large"), "Pilot/Expenses");
    expect(notes.length).toBe(150);
    for (const [, text] of notes) {
      const field = (name: string) => new RegExp(`^${name}: (.+)$`, "m").exec(frontmatter(text))?.[1] ?? "";
      if (field("type") === "refund" || !["03", "04", "05"].includes(field("date").split("-")[1])) continue;
      spent.set(field("category"), (spent.get(field("category")) ?? 0) + Number(field("amount")));
    }
    expect(spent.size).toBe(5);
    expect(Math.max(...spent.values())).toBeLessThan(1000);
    const lines = [...spent].map(([category, total]) => `${category}: ${total.toFixed(2)}`);
    const [category, total] = [...spent][0];
    return { answer: lines.join("\n"), wrong: lines.join("\n").replace(`${category}: ${total.toFixed(2)}`, `${category}: ${(total + 0.01).toFixed(2)}`) };
  },
};

describe("orchestration suite generator", () => {
  it("fails a lint answer that also names a clean note, and a rollup without open checkboxes or with a wrong day count", () => {
    const lint = solvers["orch.vault-lint"]().answer;
    const specs = under(vaultFiles("orch.vault-lint"), "Pilot/Specs").map(([path]) => baseName(path));
    const clean = specs.filter((name) => !lint.includes(name));
    expect(clean.length).toBeGreaterThan(5);
    for (const name of clean) expect(failures("orch.vault-lint", `${lint}, ${name}`).length, name).toBeGreaterThan(0);
    const rollup = solvers["orch.summary-note"]().files?.["Pilot/Rollup.md"] ?? "";
    expect(failures("orch.summary-note", "Done.", { "Pilot/Rollup.md": rollup.replaceAll("- [ ]", "- [x]") }).length).toBeGreaterThan(0);
    const oneDayOff = rollup.replace(/\((\d+) days\)/, (_, days: string) => `(${Number(days) + 1} days)`);
    expect(failures("orch.summary-note", "Done.", { "Pilot/Rollup.md": oneDayOff }).length).toBeGreaterThan(0);
  });

  it("is the committed suite file, byte for byte", () => {
    expect(
      readFileSync(ORCHESTRATION_SUITE_PATH, "utf8"),
      "run: node --import tsx scripts/eval/orchestration-cases.ts --write",
    ).toBe(orchestrationSuiteText());
  });

  it("has a solver for every case", () => {
    expect(suite.cases.map((entry) => entry.id).sort()).toEqual(Object.keys(solvers).sort());
  });

  for (const [id, solve] of Object.entries(solvers)) {
    it(`${id}: the checks pass the answer the seed files give, and fail a wrong one`, () => {
      const { answer, wrong, files, wrongFiles } = solve();
      expect(failures(id, answer, files)).toEqual([]);
      expect(failures(id, wrong, wrongFiles ?? files).length).toBeGreaterThan(0);
    });
  }
});
