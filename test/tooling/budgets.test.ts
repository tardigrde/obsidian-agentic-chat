import { describe, expect, it } from "vitest";
import { compareBudgets, renderTable } from "../../scripts/budgets-core.mjs";

const limits = { plugin_load_ms: { limit: 500, label: "Plugin load" }, bundle_kb: { limit: 1000, label: "Bundle size" } };

describe("speed and size budgets", () => {
  it("marks what is over its limit, and only that", () => {
    const rows = compareBudgets(limits, { plugin_load_ms: 501, bundle_kb: 1000 });
    expect(rows.map((row) => [row.id, row.over])).toEqual([["plugin_load_ms", true], ["bundle_kb", false]]);
    expect(renderTable(rows)).toContain("| Plugin load | 501 | 500 | **over** |");
  });

  it("fails a run that did not measure a budget", () => {
    expect(() => compareBudgets(limits, { bundle_kb: 1 })).toThrow("plugin_load_ms");
    expect(() => compareBudgets(limits, { plugin_load_ms: 0, bundle_kb: 1 })).toThrow("plugin_load_ms");
  });
});
