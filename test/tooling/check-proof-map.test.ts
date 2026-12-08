import { describe, expect, it } from "vitest";
import { proofMapErrors, runCheck } from "../../scripts/check-proof-map.mjs";

const ids = (...list: string[]) => new Set(list);
const base = { claimIds: ids("APPR-7", "APPR-1"), corpusIds: ids("S-1", "S-2"), caughtIds: ids("S-1") };

describe("proof map check", () => {
  it("passes a claim with a caught sabotage and a claim with a written exemption", () => {
    const map = { required: ["APPR-7", "APPR-1"], claims: { "APPR-7": { sabotage: ["S-1"] }, "APPR-1": { exempt: "a card layout promise: only the e2e scenario proves it" } } };
    expect(proofMapErrors({ map, ...base })).toEqual([]);
  });

  it("fails a required claim with no row", () => {
    expect(proofMapErrors({ map: { required: ["APPR-7"], claims: {} }, ...base })).toEqual(["required claim APPR-7 has no proof-map row: name a sabotage or write an exemption"]);
  });

  it("fails a sabotage that is not in the corpus, or that survives", () => {
    const missing = proofMapErrors({ map: { claims: { "APPR-7": { sabotage: ["S-9"] } } }, ...base });
    expect(missing).toEqual(["proof-map row APPR-7: sabotage S-9 is not in the corpus"]);
    const survives = proofMapErrors({ map: { claims: { "APPR-7": { sabotage: ["S-2"] } } }, ...base });
    expect(survives).toEqual(["proof-map row APPR-7: sabotage S-2 survives (it is not in the baseline's caught list)"]);
  });

  it("fails a row for an unknown claim, an empty row, a short exemption, and both at once", () => {
    expect(proofMapErrors({ map: { claims: { "NOPE-1": { exempt: "x".repeat(40) } } }, ...base })).toEqual(["proof-map row NOPE-1 names a claim that is not in the feature map"]);
    expect(proofMapErrors({ map: { claims: { "APPR-7": {} } }, ...base })).toEqual(["proof-map row APPR-7 has neither a sabotage nor an exemption"]);
    expect(proofMapErrors({ map: { claims: { "APPR-7": { exempt: "later" } } }, ...base })).toEqual(["proof-map row APPR-7: the exemption is too short to be a reason"]);
    expect(proofMapErrors({ map: { claims: { "APPR-7": { sabotage: ["S-1"], exempt: "y".repeat(40) } } }, ...base })).toEqual(["proof-map row APPR-7 has both a sabotage and an exemption: keep one"]);
  });

  it("holds for the committed map", () => {
    expect(runCheck()).toEqual([]);
  });
});
