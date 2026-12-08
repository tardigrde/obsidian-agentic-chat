import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { Notice } from "obsidian";
import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_NOTICE_MS, ERROR_NOTICE_MS, highestUnnotifiedThreshold, Notifier, showErrorNotice, showNotice } from "../../../src/ui/notifications";

describe("showNotice", () => {
  beforeEach(() => {
    (Notice as unknown as { instances: Notice[] }).instances.length = 0;
  });

  it("shows a notice for the one default duration, long enough to read", () => {
    const notice = showNotice("hello");
    expect(DEFAULT_NOTICE_MS).toBeGreaterThanOrEqual(5000);
    expect((notice as unknown as { timeout?: number }).timeout).toBe(DEFAULT_NOTICE_MS);
  });

  it("keeps an explicit duration, including 0 (stays until hidden)", () => {
    expect((showNotice("sticky", 0) as unknown as { timeout?: number }).timeout).toBe(0);
    expect((showNotice("short", 1234) as unknown as { timeout?: number }).timeout).toBe(1234);
  });

  it("shows an error for 10 s, longer than an info toast, unless the caller sets a duration", () => {
    expect(ERROR_NOTICE_MS).toBe(10_000);
    expect(ERROR_NOTICE_MS).toBeGreaterThan(DEFAULT_NOTICE_MS);
    expect((showErrorNotice("boom") as unknown as { timeout?: number }).timeout).toBe(ERROR_NOTICE_MS);
    expect((showErrorNotice("boom", 0) as unknown as { timeout?: number }).timeout).toBe(0);
  });

  it("Notifier uses the default duration for info and the error duration for errors", () => {
    const notifier = new Notifier(() => true);
    notifier.notify("info", "hi");
    notifier.notify("error", "bad");
    notifier.notify("error", "kept", 1500);
    const timeouts = (Notice as unknown as { instances: Array<{ timeout?: number }> }).instances.map((n) => n.timeout);
    expect(timeouts).toEqual([DEFAULT_NOTICE_MS, ERROR_NOTICE_MS, 1500]);
  });

  it("no source file builds a Notice directly: one helper owns the duration", () => {
    const walk = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        const full = path.join(dir, name);
        if (statSync(full).isDirectory()) return walk(full);
        return full.endsWith(".ts") ? [full] : [];
      });
    const offenders = walk(path.resolve("src"))
      .filter((file) => !file.endsWith(path.join("ui", "notifications.ts")))
      .filter((file) => /new Notice\(/.test(readFileSync(file, "utf8")))
      .map((file) => path.relative(process.cwd(), file));
    expect(offenders).toEqual([]);
  });
});

describe("Notifier", () => {
  it("suppresses non-error notifications when disabled", () => {
    const fired: string[] = [];
    const notifier = new Notifier(() => false, (m) => fired.push(m));
    expect(notifier.notify("contextWindow", "ctx")).toBe(false);
    expect(notifier.notify("cost", "cost")).toBe(false);
    expect(fired).toEqual([]);
  });

  it("always emits errors even when disabled", () => {
    const fired: string[] = [];
    const notifier = new Notifier(() => false, (m) => fired.push(m));
    expect(notifier.notify("error", "boom")).toBe(true);
    expect(fired).toEqual(["boom"]);
  });

  it("emits background notifications when enabled", () => {
    const fired: string[] = [];
    const notifier = new Notifier(() => true, (m) => fired.push(m));
    expect(notifier.notify("agentFinished", "done")).toBe(true);
    expect(fired).toEqual(["done"]);
  });
});

describe("highestUnnotifiedThreshold", () => {
  it("returns the highest reached threshold not yet notified", () => {
    expect(highestUnnotifiedThreshold(0.92, [0.75, 0.9], new Set())).toBe(0.9);
    expect(highestUnnotifiedThreshold(0.8, [0.75, 0.9], new Set())).toBe(0.75);
  });

  it("returns null when below all thresholds", () => {
    expect(highestUnnotifiedThreshold(0.5, [0.75, 0.9], new Set())).toBeNull();
  });

  it("skips thresholds already notified", () => {
    expect(highestUnnotifiedThreshold(0.8, [0.75, 0.9], new Set([0.75]))).toBeNull();
    expect(highestUnnotifiedThreshold(0.95, [0.75, 0.9], new Set([0.75]))).toBe(0.9);
  });

  it("never fires a lower threshold once a higher one was notified", () => {
    // Jumped 0.70 -> 0.95 (notified 0.9); a later 0.95 turn must stay quiet, not emit 0.75.
    expect(highestUnnotifiedThreshold(0.95, [0.75, 0.9], new Set([0.9]))).toBeNull();
  });

  it("is robust to unsorted threshold arrays", () => {
    expect(highestUnnotifiedThreshold(0.92, [0.9, 0.75], new Set())).toBe(0.9);
  });
});
