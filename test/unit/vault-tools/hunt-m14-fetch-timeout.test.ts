import { afterEach, describe, expect, it, vi } from "vitest";
import { setRequestUrlHandler } from "../../mocks/obsidian";
import { createObsidianBinaryFetcher, createObsidianFetcher } from "../../../src/tools/web-fetch";

/** M14: one web send must settle on its own (other callers bound at 30-120 s); a server that never answers must not hang the step until Stop. */

afterEach(() => {
  vi.useRealTimers();
  setRequestUrlHandler(undefined);
});

describe("M14 fetch timeout", () => {
  it("text fetcher settles against a never-answering server", async () => {
    vi.useFakeTimers();
    setRequestUrlHandler(() => new Promise(() => undefined));
    const fetcher = createObsidianFetcher();
    let settled = false;
    const pending = fetcher({ url: "https://example.com/slow" }).then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await vi.advanceTimersByTimeAsync(180_000);
    expect(settled).toBe(true);
    await pending;
  });

  it("binary fetcher settles against a never-answering server", async () => {
    vi.useFakeTimers();
    setRequestUrlHandler(() => new Promise(() => undefined));
    const fetcher = createObsidianBinaryFetcher();
    let settled = false;
    const pending = fetcher({ url: "https://example.com/slow.pdf" }).then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await vi.advanceTimersByTimeAsync(180_000);
    expect(settled).toBe(true);
    await pending;
  });
});
