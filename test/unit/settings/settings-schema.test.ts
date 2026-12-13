import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { fieldAt, forEachField, healField, normalizeWrite, UNREADABLE_TEXT } from "../../../src/settings-engine";
import { DEFAULT_SETTINGS, mergeSettings, settingsLoadProblems } from "../../../src/settings-schema";
import { type FieldSpec, SETTINGS_SPEC } from "../../../src/settings-spec";
import { isHostAllowedByAllowlist } from "../../../src/tools/web-allowlist";
import { DEPRECATIONS } from "../../../src/deprecations";

/**
 * #595: one settings schema (src/settings-spec.ts) for defaults, the load, the
 * settings-tab write gate, secrets, and the documented defaults.
 */

const contract = JSON.parse(readFileSync("test/fixtures/contract/1.x.json", "utf8")) as {
  settingKeys: string[];
  settingValues: string[];
};

const fields: Array<{ key: string; field: FieldSpec }> = [];
forEachField(SETTINGS_SPEC, (path, field) => fields.push({ key: path.join("."), field }));

/** The map field a key sits under (a key inside a keyed collection), if any. */
function underMap(key: string): FieldSpec | undefined {
  const parts = key.split(".");
  for (let end = parts.length - 1; end > 0; end -= 1) {
    const field = fieldAt(SETTINGS_SPEC, parts.slice(0, end).join("."));
    if (field) return field.kind === "map" ? field : undefined;
  }
  return undefined;
}

describe("settings schema coverage", () => {
  it("has exactly one schema field, or one map owner, for every stored 1.x setting key", () => {
    // A key a migration entry reads and drops on load has no field any more.
    const migrated = new Set(
      Object.values(DEPRECATIONS as Record<string, { kind: string; names?: readonly string[] }>)
        .filter((entry) => entry.kind === "migration")
        .flatMap((entry) => entry.names ?? []),
    );
    const uncovered = contract.settingKeys.filter(
      (key) => !fieldAt(SETTINGS_SPEC, key) && !underMap(key) && !migrated.has(`settingKeys:${key}`),
    );
    expect(uncovered).toEqual([]);
  });

  it("lists every option of every choice field in the 1.x contract, so none can disappear unnoticed", () => {
    const missing = fields.flatMap(({ key, field }) =>
      field.kind === "enum" ? field.values.filter((value) => !contract.settingValues.includes(`${key}=${value}`)).map((value) => `${key}=${value}`) : [],
    );
    expect(missing).toEqual([]);
  });

  it("builds the defaults from the schema, and the defaults pass their own checks", () => {
    for (const { key, field } of fields) {
      const value = key.split(".").reduce<unknown>((node, part) => (node as Record<string, unknown>)[part], DEFAULT_SETTINGS);
      if (field.kind === "text" && field.validate) expect(field.validate(value as string, {}).ok, key).toBe(true);
      if (field.kind === "enum") expect(field.values, key).toContain(value);
      if (field.kind === "number") expect(value as number, key).toBeGreaterThanOrEqual(field.min);
    }
    expect(mergeSettings({})).toEqual(DEFAULT_SETTINGS);
  });

  it("marks a text field kept on load with the name the load notice shows", () => {
    for (const { key, field } of fields) {
      if (field.kind === "text" && field.onInvalid === "keep") expect(field.label, key).toBeTruthy();
    }
  });
});

/** Values a hand edit, an older build, or a corrupt file may store. */
const RAW_VALUES: unknown[] = [
  undefined, null, true, false, 0, -1, 0.5, 1.7, 50.6, 100, 1_000_000, 5_000_000, 200_000_000, Number.NaN, "5",
  "", "  ", "x", " a b ", "bogus", "default", "off", "ask", "deny", "openrouter", "searxng", "otlp", "full-content",
  "http://h:8", " https://e.example/ ", "http://u:p@h:8/", "socks5://p:1", "ftp://x", "file:///tmp/t",
  "example.com", "Example.com, *.Wiki.org example.com", "intranet/docs", "host:8080",
  "Private/", "a//b", ".agentic-plugins/", "../x", "C:\\x", "localhost,127.0.0.1", "#tag, k=v", `${"a".repeat(201)}/`,
  {}, [], { url: "x" },
];

describe("the load and the settings tab apply one rule per field", () => {
  const SENTINEL = Symbol("kept");

  for (const { key, field } of fields) {
    if (field.kind === "map" || field.kind === "fixed" || field.kind === "secret" || field.kind === "secretId") continue;

    it(`${key}: a loaded value is one the settings tab accepts unchanged, or the load reports it`, () => {
      for (const raw of RAW_VALUES) {
        const loaded = healField(field, raw, {});
        const kept = field.kind === "text" && field.onInvalid === "keep" && field.validate && !field.validate(loaded as string, {}).ok;
        if (kept) {
          // Kept on purpose (the default would widen access): the notice names it.
          // Text stays as stored; anything else is a list joined by lines or the placeholder.
          if (typeof raw === "string") expect(loaded, `${key} <- ${raw}`).toBe(raw);
          else expect(loaded, `${key} <- ${JSON.stringify(raw)}`).toBe(UNREADABLE_TEXT);
          continue;
        }
        expect(normalizeWrite(field, loaded, SENTINEL), `${key} <- ${JSON.stringify(raw)}`).toEqual(loaded);
        expect(healField(field, loaded, {}), `${key}: load is stable`).toEqual(loaded);
      }
    });

    it(`${key}: a value the settings tab accepts loads as a value the tab accepts`, () => {
      for (const raw of RAW_VALUES) {
        const written = normalizeWrite(field, raw, SENTINEL);
        if (written === SENTINEL) continue;
        const loaded = healField(field, written, {});
        expect(normalizeWrite(field, loaded, SENTINEL), `${key} <- ${JSON.stringify(raw)}`).toEqual(loaded);
      }
    });
  }
});

describe("a load never widens access", () => {
  it("keeps an unreadable allowlist, and web fetch then allows no host it does not name", () => {
    const merged = mergeSettings({ web: { allowedHosts: "intranet/docs" } } as never);
    expect(merged.web.allowedHosts).toBe("intranet/docs");
    expect(isHostAllowedByAllowlist("example.com", merged.web.allowedHosts)).toBe(false);
  });

  it("names a kept allowlist and too-long ignored paths in the load notice", () => {
    const merged = mergeSettings({ web: { allowedHosts: "intranet/docs" }, ignoredGlobs: `Private/\n${"a".repeat(201)}/` } as never);
    expect(merged.ignoredGlobs).toBe(`Private/\n${"a".repeat(201)}/`);
    const problems = settingsLoadProblems(merged, ".obsidian");
    expect(problems).toHaveLength(2);
    expect(problems).toContainEqual(expect.stringMatching(/^Allowed hosts: "intranet\/docs" is not a host name\./));
    expect(problems).toContainEqual(expect.stringMatching(/^Ignored paths: .*the limit is 200/));
    for (const problem of problems) expect(problem).not.toMatch(/saved/i);
  });

  it("names a base URL that is not a URL, and keeps it", () => {
    const merged = mergeSettings({ openaiCompatibleBaseUrl: "gateway.local:3000" });
    expect(merged.openaiCompatibleBaseUrl).toBe("gateway.local:3000");
    expect(settingsLoadProblems(merged)).toEqual([expect.stringMatching(/^OpenAI-compatible base URL: /)]);
  });

  it("reports nothing for the defaults", () => {
    expect(settingsLoadProblems(DEFAULT_SETTINGS, ".obsidian")).toEqual([]);
  });
});

describe("settings tab rows write through the one gate", () => {
  const TAB_FILES = [
    "src/settings-tab-agent.ts",
    "src/settings-tab-models.ts",
    "src/settings-tab-web.ts",
    "src/settings-tab-plugins.ts",
    "src/settings-tab-ignored-files.ts",
  ];
  // A gateway preset fills three fields at once from a fixed table (applyOpenAICompatiblePreset).
  const PRESET_WRITES = new Set(["provider", "openaiCompatibleBaseUrl", "openaiCompatibleApiFormat"]);

  it("assigns a setting directly only for a secret value or a keyed collection", () => {
    const direct: string[] = [];
    for (const file of TAB_FILES) {
      for (const match of readFileSync(file, "utf8").matchAll(/\bsettings\.([\w.]+)(?:\[[^\]]+\])?\s*=(?!=)/g)) {
        const key = match[1];
        const field = fieldAt(SETTINGS_SPEC, key);
        const allowed = field?.kind === "secret" || field?.kind === "map" || underMap(`${key}.x`) !== undefined || (file.endsWith("models.ts") && PRESET_WRITES.has(key));
        if (!allowed) direct.push(`${file}: settings.${key}`);
      }
    }
    expect(direct).toEqual([]);
  });
});

/** How docs/reference/settings.md writes a default: on/off, empty, or the value in backticks. */
function documentedDefault(field: FieldSpec): string {
  if (field.kind === "bool") return field.default ? "on" : "off";
  if (field.kind === "text" && field.default === "") return "empty";
  if (field.kind === "text" || field.kind === "enum" || field.kind === "number") return `\`${field.default}\``;
  throw new Error(`no documented form for a ${field.kind} field`);
}

describe("settings reference docs", () => {
  const lines = readFileSync("docs/reference/settings.md", "utf8").split("\n");
  const marked = (key: string): string[] => lines.filter((line) => line.includes(`<!-- key: ${key} -->`));

  it("states the schema default on every line marked with a field's key", () => {
    const wrong: string[] = [];
    for (const { key, field } of fields) {
      if (!("doc" in field && field.doc)) continue;
      const found = marked(key);
      if (found.length === 0) wrong.push(`${key}: no <!-- key: ${key} --> marker`);
      for (const line of found) {
        if (!line.toLowerCase().includes(documentedDefault(field).toLowerCase())) wrong.push(`${key}: the line does not say ${documentedDefault(field)}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it("marks only documented schema fields", () => {
    const keys = lines.flatMap((line) => [...line.matchAll(/<!-- key: ([\w.]+) -->/g)].map((match) => match[1]));
    const unknown = keys.filter((key) => {
      const field = fieldAt(SETTINGS_SPEC, key);
      return !field || !("doc" in field && field.doc);
    });
    expect(unknown).toEqual([]);
  });
});
