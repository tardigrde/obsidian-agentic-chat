import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  ChaosGuardError,
  DEFAULT_EXPLORE_CAPS,
  SEED_MARKER,
  TEMP_PREFIX,
  assertSafeVaultPath,
  assertSeedMarker,
  decideStop,
  estimateTokens,
  parseCaps,
  redactSecrets,
  selectMode,
  readsUsage,
  recordsVideo,
} from "../../scripts/chaos/monkey-core";

describe("chaos monkey caps", () => {
  it("keeps the base it is given when no cap is given", () => {
    expect(parseCaps({}, DEFAULT_EXPLORE_CAPS)).toEqual(DEFAULT_EXPLORE_CAPS);
  });

  it("parses explicit caps from strings", () => {
    expect(parseCaps({ maxSteps: "3", maxSeconds: "45", maxCalls: "2", maxTokens: "1000" }, DEFAULT_EXPLORE_CAPS)).toEqual({
      maxSteps: 3,
      maxSeconds: 45,
      maxCalls: 2,
      maxTokens: 1000,
    });
  });

  it("rejects zero, negative, and fractional caps so a typo cannot remove them", () => {
    for (const value of ["0", "-1", "1.5", "many"]) {
      expect(() => parseCaps({ maxSteps: value }, DEFAULT_EXPLORE_CAPS)).toThrow(ChaosGuardError);
    }
  });
});

describe("chaos monkey mode selection", () => {
  it("has two modes: fuzz (the default) and explore", () => {
    expect(selectMode(undefined, undefined)).toEqual({ mode: "fuzz" });
    expect(selectMode("explore", undefined)).toEqual({ mode: "explore" });
    expect(selectMode("FUZZ", undefined)).toEqual({ mode: "fuzz" });
  });

  it("names the replacement for the removed scripted modes, and refuses --target", () => {
    for (const mode of ["focused", "generic", "smoke"]) {
      expect(() => selectMode(mode, undefined)).toThrow(new RegExp(`--mode ${mode} was removed.*--mode fuzz.*--mode explore --live`));
    }
    expect(() => selectMode("fuzz", "settings")).toThrow(/--target was removed/);
    expect(() => selectMode("chaos", undefined)).toThrow(ChaosGuardError);
  });

});

const tempRoots: string[] = [];

function guardTempRoot(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "chaos-monkey-guard-"));
  tempRoots.push(root);
  return root;
}

afterAll(() => {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
});

describe("chaos monkey vault guard", () => {
  it("accepts a fresh directory under the temp root with the prefix", () => {
    const root = guardTempRoot();
    const vault = path.join(root, `${TEMP_PREFIX}run`, "vault");
    expect(assertSafeVaultPath(vault, root)).toBe(path.resolve(vault));
  });

  it("rejects a real vault, the temp root itself, and a path outside the temp root", () => {
    const root = guardTempRoot();
    for (const candidate of [
      path.join(os.homedir(), "MyTestVault"),
      root,
      path.join(root, "not-prefixed", "vault"),
      "/etc",
    ]) {
      expect(() => assertSafeVaultPath(candidate, root)).toThrow(ChaosGuardError);
    }
  });

  it("rejects the seeded home vault even when it is named like a plain folder", () => {
    expect(() => assertSafeVaultPath(path.join(os.homedir(), ".obsidian", "vault"), os.tmpdir())).toThrow(
      ChaosGuardError,
    );
  });

  it("requires the seed marker written by the runner", () => {
    const root = guardTempRoot();
    const marker = path.join(root, SEED_MARKER);
    expect(() => assertSeedMarker(marker)).toThrow(ChaosGuardError);
    writeFileSync(marker, "chaos-monkey\n");
    expect(() => assertSeedMarker(marker)).not.toThrow();
    writeFileSync(marker, "something else\n");
    expect(() => assertSeedMarker(marker)).toThrow(ChaosGuardError);
  });
});

describe("chaos monkey stop rule", () => {
  const caps = { maxSteps: 3, maxSeconds: 10, maxCalls: 2, maxTokens: 100 };

  it("continues while every cap has room", () => {
    expect(decideStop(caps, { startedAt: 0, steps: 1, calls: 1, tokens: 50, now: 1_000 })).toEqual({
      stop: false,
    });
  });

  it("stops on each cap and on cancel", () => {
    expect(decideStop(caps, { startedAt: 0, steps: 3, calls: 0, tokens: 0, now: 1000 })).toEqual({
      stop: true,
      reason: "max-steps",
    });
    expect(decideStop(caps, { startedAt: 0, steps: 0, calls: 0, tokens: 0, now: 10_000 })).toEqual({
      stop: true,
      reason: "max-seconds",
    });
    expect(decideStop(caps, { startedAt: 0, steps: 0, calls: 2, tokens: 0, now: 1000 })).toEqual({
      stop: true,
      reason: "max-calls",
    });
    expect(decideStop(caps, { startedAt: 0, steps: 0, calls: 0, tokens: 100, now: 1000 })).toEqual({
      stop: true,
      reason: "max-tokens",
    });
    expect(decideStop(caps, { startedAt: 0, steps: 0, calls: 0, tokens: 0, now: 1000, canceled: true })).toEqual({
      stop: true,
      reason: "canceled",
    });
  });
});

describe("chaos monkey redaction and token estimate", () => {
  it("replaces every secret and leaves short values alone", () => {
    expect(redactSecrets("key sk-live-123 and sk-live-123", ["sk-live-123", undefined, "ab"])).toBe(
      "key [redacted] and [redacted]",
    );
  });

  it("estimates tokens from characters and seconds", () => {
    expect(estimateTokens("a".repeat(400))).toBe(100);
    expect(estimateTokens("", 10)).toBe(40);
  });
});

describe("chaos monkey usage and recording", () => {
  it("reads a live run's usage after every step, so no burst outruns the caps", () => {
    expect([1, 2, 7].every((step) => readsUsage({ live: true, byModel: false, step }))).toBe(true);
    expect([1, 2, 10].map((step) => readsUsage({ live: false, byModel: false, step }))).toEqual([false, false, true]);
    expect(readsUsage({ live: false, byModel: true, step: 3 })).toBe(true);
  });

  it("records the replay of a fuzz run, and a real display only when asked", () => {
    const run = { mode: "fuzz", replay: false, realDisplay: false, asked: false };
    expect(recordsVideo(run)).toBe(false);
    expect(recordsVideo({ ...run, replay: true })).toBe(true);
    expect(recordsVideo({ ...run, mode: "explore" })).toBe(true);
    expect(recordsVideo({ ...run, replay: true, realDisplay: true })).toBe(false);
    expect(recordsVideo({ ...run, replay: true, realDisplay: true, asked: true })).toBe(true);
  });
});
