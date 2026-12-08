import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { featureClaimIds as idsOf, scenarioClaimIds } from "../../scripts/claims.mjs";

/**
 * A scenario names the promises it proves in `claims`. A made-up or misread id
 * makes the report say a promise is covered when it is not, so every id must be
 * a real row of the feature map. A scenario that proves no agreed promise says
 * `claims: []`.
 */

const FEATURES = path.join(".agents", "skills", "app", "features");
const SCENARIOS = path.join("test", "e2e", "scenarios");

function featureClaimIds(): Set<string> {
  const files = readdirSync(FEATURES).filter((name) => name.endsWith(".md"));
  return new Set(files.flatMap((file) => idsOf(readFileSync(path.join(FEATURES, file), "utf8"))));
}

function scenarioClaims(): Array<{ file: string; ids: string[] }> {
  return readdirSync(SCENARIOS)
    .filter((name) => name.endsWith(".scenario.ts"))
    .flatMap((file) => scenarioClaimIds(readFileSync(path.join(SCENARIOS, file), "utf8")).map((ids) => ({ file, ids })));
}

describe("scenario claims", () => {
  it("finds the feature map and the scenarios", () => {
    expect(featureClaimIds().size).toBeGreaterThan(50);
    expect(scenarioClaims().length).toBeGreaterThan(5);
  });

  it("names only claims that exist in the feature map", () => {
    const known = featureClaimIds();
    const unknown = scenarioClaims().flatMap(({ file, ids }) => ids.filter((id) => !known.has(id)).map((id) => `${file}: ${id}`));
    expect(unknown).toEqual([]);
  });

  it("the check can fail: an id that is not in the map is reported", () => {
    expect(featureClaimIds().has("PRIV-1")).toBe(false);
    expect(featureClaimIds().has("APPR-5")).toBe(true);
  });
});
