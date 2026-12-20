import { afterEach, describe, expect, it, vi } from "vitest";
import { fnv1a32 } from "../../../src/utils/hash";
import { request, withTimeout } from "../../../src/utils/async";
import { DEFAULT_MAX_SYNC_HASH_CHARS, sha256Hex, sha256HexAsync } from "../../../src/utils/sha256";

describe("fnv1a32", () => {
  it("matches the published FNV-1a 32-bit vectors", () => {
    expect(fnv1a32("")).toBe(0x811c9dc5);
    expect(fnv1a32("a")).toBe(0xe40c292c);
    expect(fnv1a32("foobar")).toBe(0xbf9cf968);
  });

  it("hashes code units by default and code points on request", () => {
    // Identical inside the BMP; different for a surrogate pair.
    expect(fnv1a32("abc", { codePoints: true })).toBe(fnv1a32("abc"));
    expect(fnv1a32("😀", { codePoints: true })).not.toBe(fnv1a32("😀"));
  });
});

describe("withTimeout", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("clears its timer when the promise settles first", async () => {
    vi.useFakeTimers();
    await expect(withTimeout(Promise.resolve("ok"), 5_000)).resolves.toBe("ok");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects with the caller's error when the timer wins", async () => {
    vi.useFakeTimers();
    const pending = withTimeout(new Promise(() => undefined), 100, () => new Error("too slow"));
    const assertion = expect(pending).rejects.toThrow("too slow");
    await vi.advanceTimersByTimeAsync(100);
    await assertion;
  });
});

describe("request", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("aborts the work signal on timeout even when the caller passes a signal", async () => {
    vi.useFakeTimers();
    const caller = new AbortController();
    let workSignal: AbortSignal | undefined;
    const pending = request({
      label: "fetch",
      timeoutMs: 100,
      signal: caller.signal,
      run: (signal) => {
        workSignal = signal;
        return new Promise<never>(() => undefined);
      },
    });
    const assertion = expect(pending).rejects.toThrow("fetch timed out after 100 ms.");
    await vi.advanceTimersByTimeAsync(100);
    await assertion;
    expect(workSignal?.aborted).toBe(true);
  });

  it("links the caller abort to the work signal", async () => {
    const caller = new AbortController();
    let workSignal: AbortSignal | undefined;
    const pending = request({
      label: "fetch",
      timeoutMs: 5_000,
      signal: caller.signal,
      run: (signal) => {
        workSignal = signal;
        return new Promise<never>(() => undefined);
      },
    });
    caller.abort();
    await expect(pending).rejects.toThrow("Aborted.");
    expect(workSignal?.aborted).toBe(true);
  });
});

describe("sha256HexAsync", () => {
  it("bounds the synchronous fallback in sha256.ts and returns null above the limit", async () => {
    const original = Object.getOwnPropertyDescriptor(window, "crypto");
    Object.defineProperty(window, "crypto", { configurable: true, value: {} });
    try {
      expect(await sha256HexAsync("ok")).toBe(sha256Hex("ok"));
      const big = "x".repeat(DEFAULT_MAX_SYNC_HASH_CHARS + 1);
      expect(await sha256HexAsync(big)).toBeNull();
      expect(await sha256HexAsync("abc", 2)).toBeNull();
    } finally {
      if (original) Object.defineProperty(window, "crypto", original);
    }
  });

  it("uses WebCrypto for large input instead of the sync cap", async () => {
    const big = "x".repeat(DEFAULT_MAX_SYNC_HASH_CHARS + 10);
    await expect(sha256HexAsync(big)).resolves.not.toBeNull();
  });
});
