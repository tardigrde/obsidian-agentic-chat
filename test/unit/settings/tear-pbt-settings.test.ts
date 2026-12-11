import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, mergeSettings } from "../../../src/settings-schema";
import { healMcpServerStateMap, normalizeMcpServerId } from "../../../src/mcp/settings";

/**
 * Tear trial, phase 2 (2026-12-11): settings witnesses from the slice
 * reports, scoped by the stress-test verdicts. The heal deviations below
 * were verified by probe on 2026-12-11; each it.fails flips loud when fixed.
 */

type Json = Record<string, unknown>;

describe("settings heal (tear trial witnesses)", () => {
  // Live deviation: clampSampleRate coerces with Number(value) before the
  // primitive-leaf heal, so wrong-type stored values become numbers the heal
  // then keeps ("50" -> 50, "" -> 0, true -> 1) instead of the default 100.
  it.fails("sampleRate falls back to the default for wrong-type stored values", () => {
    for (const stored of ["50", "", true]) {
      expect(mergeSettings({ observability: { sampleRate: stored } } as never).observability.sampleRate).toBe(
        DEFAULT_SETTINGS.observability.sampleRate,
      );
    }
  });

  // Live deviation: group spreads accept strings/arrays and persist index
  // junk keys ("deny" -> {"0":"d",...}) alongside the real keys, forever.
  it.fails("no index junk keys survive a merge of string/array group values", () => {
    const merged = mergeSettings({ privacy: "deny", web: ["a"] } as never) as unknown as Json;
    expect(Object.keys(merged.privacy as Json).filter((key) => /^\d+$/.test(key))).toEqual([]);
    expect(Object.keys(merged.web as Json).filter((key) => /^\d+$/.test(key))).toEqual([]);
  });

  // Live deviation: keepUnknownKeys tests `key in healed`, which sees the
  // prototype chain, so a future nested key named toString is dropped on save.
  it.fails("a future nested key named toString survives a downgrade save", () => {
    const merged = mergeSettings({ observability: { toString: 123 } } as never) as unknown as Json;
    expect((merged.observability as Json).toString).toBe(123);
  });

  it("merge is a fixed point: merging a healed blob changes nothing", () => {
    const stored = {
      thinkingLevel: "ultra",
      notifications: { enabled: "yes", costAlertUsd: "x" },
      observability: { sampleRate: "not-a-number" },
      futureTop: { nested: [1, 2, 3] },
    } as never;
    const once = mergeSettings(stored);
    expect(mergeSettings(once as never)).toEqual(once);
  });
});

describe("MCP server id collisions (tear trial witnesses)", () => {
  // Live deviation verified by reading: normalizeMcpServerId lowercases,
  // maps non-[a-z0-9_] to _, then slices at 32 chars with no hash suffix, so
  // distinct ids collide; healMcpServerStateMap is first-wins and silently
  // drops the later record (secrets included). UI-created ids are unique,
  // so reachability needs hand-edited or synced data.json.
  it.fails("colliding normalized ids keep both records", () => {
    const healed = healMcpServerStateMap({
      "a-b": { url: "https://one.example/mcp" },
      a_b: { url: "https://two.example/mcp" },
    } as never);
    expect(Object.keys(healed)).toHaveLength(2);
  });

  it("normalization is deterministic and case-folding", () => {
    expect(normalizeMcpServerId("My Server")).toBe(normalizeMcpServerId("my-server"));
    expect(normalizeMcpServerId("My Server")).toBe("my_server");
  });
});
