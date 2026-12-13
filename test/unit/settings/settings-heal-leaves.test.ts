import { deprecationsInUse, resetDeprecationsInUse } from "../../../src/deprecations";
import { describe, expect, it } from "vitest";
import { MemorySecretStore, settingsForStorage } from "../../../src/secrets/secret-store";
import { DEFAULT_SETTINGS, mergeSettings, settingsField } from "../../../src/settings-schema";
import { UNREADABLE_TEXT } from "../../../src/settings-engine";

type Json = Record<string, unknown>;
type Leaf = { path: string[]; value: unknown };

/** Every primitive leaf of the default settings, including nested groups. */
function primitiveLeaves(node: unknown, path: string[] = [], out: Leaf[] = []): Leaf[] {
  if (Array.isArray(node)) return out;
  if (node && typeof node === "object") {
    for (const [key, value] of Object.entries(node as Json)) primitiveLeaves(value, [...path, key], out);
    return out;
  }
  out.push({ path, value: node });
  return out;
}

function wrongType(value: unknown): unknown {
  if (typeof value === "string") return 42;
  if (typeof value === "number") return "not-a-number";
  if (typeof value === "boolean") return "yes";
  throw new Error(`No wrong-type fixture for ${typeof value}`);
}

function read(root: unknown, path: string[]): unknown {
  return path.reduce<unknown>((value, part) => (value as Json | undefined)?.[part], root);
}

function write(root: Json, path: string[], value: unknown): void {
  let target = root;
  for (const part of path.slice(0, -1)) target = target[part] as Json;
  target[path[path.length - 1]] = value;
}

const leaves = primitiveLeaves(DEFAULT_SETTINGS);
/** settingsVersion is a load gate, not a heal leaf: a present wrong type is refused in settings.test.ts. */
const healLeaves = leaves.filter((leaf) => leaf.path.join(".") !== "settingsVersion");

describe("thinking level default", () => {
  it("starts a fresh install at default: the request names no effort and the provider decides", () => {
    expect(DEFAULT_SETTINGS.thinkingLevel).toBe("default");
    expect(mergeSettings({}).thinkingLevel).toBe("default");
    expect(mergeSettings(null).thinkingLevel).toBe("default");
  });

  it("keeps a stored level, including low and off, and heals an unknown one to default", () => {
    expect(mergeSettings({ thinkingLevel: "low" }).thinkingLevel).toBe("low");
    expect(mergeSettings({ thinkingLevel: "high" }).thinkingLevel).toBe("high");
    expect(mergeSettings({ thinkingLevel: "off", provider: "openrouter" }).thinkingLevel).toBe("off");
    expect(mergeSettings({ thinkingLevel: "ultra" } as never).thinkingLevel).toBe("default");
  });

  it("reads a pre-1.2 off on OpenAI-compatible or Ollama as default: it was the only choice and sent nothing", () => {
    resetDeprecationsInUse();
    expect(mergeSettings({ thinkingLevel: "off", provider: "openai-compatible" }).thinkingLevel).toBe("default");
    expect(mergeSettings({ thinkingLevel: "off", provider: "ollama" }).thinkingLevel).toBe("default");
    expect(deprecationsInUse().map((entry) => entry.id)).toContain("settings-thinking-off-default");
  });

  it("keeps an off chosen after the migration, and the migration runs once", () => {
    const migrated = mergeSettings({ thinkingLevel: "off", provider: "openai-compatible" });
    expect(migrated.thinkingDefaultMigrated).toBe(true);
    expect(mergeSettings({ ...migrated, thinkingLevel: "off" }).thinkingLevel).toBe("off");
  });
});

describe("mergeSettings heals every primitive leaf", () => {
  it("walks a broad table of defaults", () => {
    expect(leaves.length).toBeGreaterThan(40);
  });

  for (const leaf of healLeaves) {
    const name = leaf.path.join(".");
    it(`heals ${name} to its default when the stored type is wrong`, () => {
      const stored = structuredClone(DEFAULT_SETTINGS) as unknown as Json;
      write(stored, leaf.path, wrongType(leaf.value));
      const merged = mergeSettings(stored as never) as unknown as Json;
      // A field may name a narrower value for a corrupt one (a sample rate exports nothing).
      const field = settingsField(name);
      // A keep field (allowlist, ignored paths, base URL) loads a placeholder the notice names.
      const expected = field?.kind === "number" && field.corrupt !== undefined
        ? field.corrupt
        : field?.kind === "text" && field.onInvalid === "keep" ? UNREADABLE_TEXT : leaf.value;
      expect(read(merged, leaf.path), `${name} <- ${typeof wrongType(leaf.value)}`).toBe(expected);
    });
  }

  it("heals the corrupt leaves named by the audit", () => {
    const merged = mergeSettings({
      thinkingLevel: "ultra",
      ignoredGlobs: ["Private/"],
      openrouterModel: 42,
      ollamaModel: { id: "llama3.1" },
      notifications: { enabled: "yes", costAlertUsd: "x", costCapUsd: -1 },
      compaction: { enabled: "yes" },
    } as never);

    expect(merged.thinkingLevel).toBe(DEFAULT_SETTINGS.thinkingLevel);
    // A list of rules is read as one rule per line: dropping it would unhide Private/.
    expect(merged.ignoredGlobs).toBe("Private/");
    expect(merged.openrouterModel).toBe(DEFAULT_SETTINGS.openrouterModel);
    expect(merged.ollamaModel).toBe(DEFAULT_SETTINGS.ollamaModel);
    expect(merged.notifications).toEqual(DEFAULT_SETTINGS.notifications);
    expect(merged.compaction).toEqual(DEFAULT_SETTINGS.compaction);
  });
});

describe("settings a newer 1.x wrote", () => {
  it("keeps unknown keys, top-level and nested, so a downgrade and save loses nothing", () => {
    const stored = {
      settingsVersion: DEFAULT_SETTINGS.settingsVersion,
      futureTopLevel: { on: true },
      approval: { mutating: "ask", perTool: {}, futureApproval: "session" },
      network: { proxyUrl: "", noProxy: "", futureNetwork: 3 },
      mcp: { enabled: false, futureMcp: ["a"] },
      plugins: { folder: ".agents/plugins", enabled: {}, sources: {}, mcpState: {}, futurePlugins: true },
      observability: { enabled: false, futureObservability: "x" },
      notifications: { futureNotice: 1 },
    };
    const merged = mergeSettings(stored as never) as unknown as Record<string, Record<string, unknown>>;
    expect(merged.futureTopLevel).toEqual({ on: true });
    expect(merged.approval.futureApproval).toBe("session");
    expect(merged.network.futureNetwork).toBe(3);
    expect(merged.mcp.futureMcp).toEqual(["a"]);
    expect(merged.plugins.futurePlugins).toBe(true);
    expect(merged.observability.futureObservability).toBe("x");
    expect(merged.notifications.futureNotice).toBe(1);

    const saved = settingsForStorage(merged as never, new MemorySecretStore()) as unknown as Record<string, Record<string, unknown>>;
    expect(saved.futureTopLevel).toEqual({ on: true });
    expect(saved.approval.futureApproval).toBe("session");
    expect(saved.observability.futureObservability).toBe("x");
  });

  it("keeps a top-level __proto__ key as own data, prototype untouched, through a save", () => {
    const stored: unknown = JSON.parse('{"__proto__":{"x":1}}');
    const merged = mergeSettings(stored as never);
    expect(Object.prototype.hasOwnProperty.call(merged, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(merged)).toBe(Object.prototype);
    expect((merged as unknown as Record<string, unknown>)["__proto__"]).toEqual({ x: 1 });

    const saved = settingsForStorage(merged, new MemorySecretStore()) as unknown as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(saved, "__proto__")).toBe(true);
    const roundTripped = JSON.parse(JSON.stringify(saved)) as Record<string, unknown>;
    expect(roundTripped["__proto__"]).toEqual({ x: 1 });
  });

  it("still drops retired keys", () => {
    const merged = mergeSettings({ approval: { mutating: "ask", perTool: {}, workingDirs: ["A"] } } as never) as unknown as Record<string, Record<string, unknown>>;
    expect(merged.approval).not.toHaveProperty("workingDirs");
  });
});
