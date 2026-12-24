import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  budgetFrom,
  compareBudget,
  measure,
  tightenBudget,
  type ComplexityBudget,
} from "../../scripts/check-complexity.mjs";

const temporaryDirs: string[] = [];

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "complexity-gate-"));
  temporaryDirs.push(root);
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(root, "src", name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  return root;
}

afterEach(() => {
  for (const dir of temporaryDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("complexity budget", () => {
  it("measures file lines, module-level mutable state, and import edges between src folders", () => {
    const root = fixture({
      "main.ts": 'import { a } from "./agent/a";\nimport type { T } from "./ui/t";\nexport const x: T = a;\n',
      "agent/a.ts": [
        'import { b } from "./b";',
        "let counter = 0;",
        "const cache = new Map<string, number>();",
        'const LOOKUP = new Set(["read", "search"]);',
        "export const a = b + counter + cache.size + LOOKUP.size;",
        "export function f(): number { let local = 1; return local; }",
      ].join("\n"),
      "agent/b.ts": "export const b = 1;\n",
      "ui/t.ts": 'import { b } from "../agent/b";\nexport type T = typeof b;\n',
      "vendor/big.ts": "let ignored = 1;\n",
      "types.d.ts": "declare let ignored: number;\n",
    });
    const measured = measure(root);
    expect(measured.fileLines["src/agent/a.ts"]).toBe(6);
    expect(Object.keys(measured.fileLines)).not.toContain("src/vendor/big.ts");
    expect(Object.keys(measured.fileLines)).not.toContain("src/types.d.ts");
    // A top-level `let` and an empty Map count; a lookup table built from data and a local `let` do not.
    expect(measured.mutableState).toEqual({ "src/agent/a.ts": 2 });
    // Type imports count: they are a dependency too. Edges inside one folder do not.
    expect(measured.importEdges).toEqual(["(root) -> agent", "(root) -> ui", "ui -> agent"]);
  });

  it("measures a Svelte component: its lines, the state of its module script, and its imports", () => {
    const root = fixture({
      "ui/row.svelte": '<script module lang="ts">\n  let shared = 0;\n</script>\n<script lang="ts">\n  import { b } from "../agent/b";\n  let own = $state(b);\n</script>\n<p>{own}{shared}</p>\n',
      "agent/b.ts": "export const b = 1;\n",
    });
    expect(measure(root)).toEqual({
      fileLines: { "src/agent/b.ts": 1, "src/ui/row.svelte": 8 },
      mutableState: { "src/ui/row.svelte": 1 },
      importEdges: ["ui -> agent"],
    });
  });

  it.each(['module lang="ts"', 'lang="ts" context = "module"', "context='module' lang=\"ts\""])("knows the module script of a component: <script %s>", (attributes) => {
    const root = fixture({
      "ui/row.svelte": `<script ${attributes}>\n  let shared = 0;\n</script>\n<script lang="ts" generics="T extends import('x').module | Set<T>">\n  let own = 0;\n</script>\n`,
    });
    expect(measure(root).mutableState).toEqual({ "src/ui/row.svelte": 1 });
  });

  it("fails a new big file, a grown file, new state, and a new import edge", () => {
    const budget: ComplexityBudget = {
      maxNewFileLines: 10,
      fileLines: { "src/big.ts": 20 },
      mutableState: { "src/state.ts": 1 },
      importEdges: ["ui -> agent"],
    };
    const result = compareBudget(
      {
        fileLines: { "src/big.ts": 21, "src/new.ts": 11, "src/small.ts": 10, "src/state.ts": 3 },
        mutableState: { "src/state.ts": 2, "src/fresh.ts": 1 },
        importEdges: ["agent -> ui", "ui -> agent"],
      },
      budget,
    );
    expect(result.over).toEqual([
      "src/big.ts: 21 lines, budget 20",
      "src/new.ts: 11 lines, a file outside the budget may have 10",
      "src/fresh.ts: 1 module-level mutable value(s), budget 0",
      "src/state.ts: 2 module-level mutable value(s), budget 1",
      "new import edge: agent -> ui",
    ]);
    expect(result.stale).toEqual([]);
  });

  it("names every number that went down, so the budget is lowered with it", () => {
    const budget: ComplexityBudget = {
      maxNewFileLines: 10,
      fileLines: { "src/big.ts": 20, "src/gone.ts": 30, "src/shrunk.ts": 15 },
      mutableState: { "src/state.ts": 2 },
      importEdges: ["agent -> ui", "ui -> agent"],
    };
    const measured = {
      fileLines: { "src/big.ts": 18, "src/shrunk.ts": 9, "src/state.ts": 5 },
      mutableState: { "src/state.ts": 1 },
      importEdges: ["ui -> agent"],
    };
    const result = compareBudget(measured, budget);
    expect(result.over).toEqual([]);
    expect(result.stale).toEqual([
      "src/big.ts: 18 lines, budget 20",
      "src/gone.ts: gone, budget 30 lines",
      "src/shrunk.ts: 9 lines, budget 15",
      "src/state.ts: 1 module-level mutable value(s), budget 2",
      "import edge gone: agent -> ui",
    ]);
    // Tighten lowers every number and drops what is gone; nothing is ever raised or added.
    expect(tightenBudget(measured, budget)).toEqual({
      maxNewFileLines: 10,
      fileLines: { "src/big.ts": 18 },
      mutableState: { "src/state.ts": 1 },
      importEdges: ["ui -> agent"],
    });
    expect(compareBudget(measured, tightenBudget(measured, budget))).toEqual({ over: [], stale: [] });
    // A budget written from a measure holds it exactly.
    expect(compareBudget(measured, budgetFrom(measured, 10))).toEqual({ over: [], stale: [] });
    expect(budgetFrom(measured, 10).fileLines).toEqual({ "src/big.ts": 18 });
  });

  it("tighten never raises a number or admits a new entry", () => {
    const budget: ComplexityBudget = { maxNewFileLines: 10, fileLines: { "src/big.ts": 20 }, mutableState: {}, importEdges: [] };
    const measured = { fileLines: { "src/big.ts": 25, "src/new.ts": 40 }, mutableState: { "src/s.ts": 1 }, importEdges: ["a -> b"] };
    expect(tightenBudget(measured, budget)).toEqual(budget);
    expect(compareBudget(measured, tightenBudget(measured, budget)).over).toHaveLength(4);
  });
});
