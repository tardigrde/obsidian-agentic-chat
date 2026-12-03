import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { healMode } from "../src/agent/modes";
import { DEPRECATIONS, deprecationsInUse, resetDeprecationsInUse } from "../src/deprecations";
import { migrateLegacyPlaintextSecrets } from "../src/secrets/legacy-plaintext";
import { MemorySecretStore } from "../src/secrets/secret-store";
import { mergeSettings } from "../src/settings-schema";
import { retiredCommandHint } from "../src/ui/commands";
import { listFiles } from "../scripts/lib/glob.mjs";

const CALL = /\bdeprecated\(\s*"([^"]+)"\s*\)/g;

function callSites(): Map<string, string[]> {
  const sites = new Map<string, string[]>();
  for (const file of listFiles(process.cwd(), "src")) {
    if (!/\.tsx?$/.test(file) || file === path.join("src", "deprecations.ts")) continue;
    for (const match of readFileSync(file, "utf8").matchAll(CALL)) {
      sites.set(match[1], [...(sites.get(match[1]) ?? []), file]);
    }
  }
  return sites;
}

describe("deprecations", () => {
  afterEach(() => resetDeprecationsInUse());

  it("has a call site for every entry, and an entry for every call site", () => {
    const sites = callSites();
    const ids = Object.keys(DEPRECATIONS);
    expect(ids.filter((id) => !sites.has(id)), "entry with no deprecated() call: wire it or delete the entry").toEqual([]);
    expect([...sites.keys()].filter((id) => !ids.includes(id)), "deprecated() call with no entry").toEqual([]);
  });

  it("is empty of entries due at this version: a major release deletes them", () => {
    const major = Number(JSON.parse(readFileSync("manifest.json", "utf8")).version.split(".")[0]);
    const due = Object.entries(DEPRECATIONS)
      .filter(([, entry]) => Number(entry.removeIn.split(".")[0]) <= major)
      .map(([id]) => id);
    expect(due, "delete these legacy paths and their entries").toEqual([]);
  });

  it("records the legacy paths that ran, for /doctor", () => {
    expect(deprecationsInUse()).toEqual([]);
    healMode("ask");
    mergeSettings({ outputStyle: "concise" } as never);
    retiredCommandHint("mode");
    migrateLegacyPlaintextSecrets({ openrouterApiKey: "fixture-not-a-real-key" }, new MemorySecretStore());
    expect(deprecationsInUse().map((entry) => entry.id)).toEqual([
      "settings-retired-keys",
      "settings-retired-modes",
      "secrets-legacy-plaintext",
      "slash-retired-command-hints",
    ]);
    healMode("safe");
    mergeSettings({});
    resetDeprecationsInUse();
    healMode("safe");
    migrateLegacyPlaintextSecrets({ openrouterApiKey: "" }, new MemorySecretStore());
    expect(deprecationsInUse(), "an empty legacy field is not a legacy path in use").toEqual([]);
  });

});
