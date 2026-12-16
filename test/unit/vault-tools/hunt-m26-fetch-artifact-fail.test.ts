import { describe, expect, it } from "vitest";
import { attemptAsync } from "../support/attempt";
import { createWebFetchTool, type WebFetcher } from "../../../src/tools/web-fetch";
import type { ToolArtifactStoreLike } from "../../../src/artifacts/tool-artifact-store";

/** M26: the fetched page is the primary result; a failed artifact sidecar write must not discard it. */

describe("M26 fetch_url artifact failure", () => {
  it.fails("A08-M26: returns the page text when the artifact store rejects the write", async () => {
    const fetcher: WebFetcher = async () => ({
      status: 200,
      text: "Good page content about gardening tools and seasons.",
      headers: { "content-type": "text/plain" },
    });
    const store: ToolArtifactStoreLike = {
      async writeArtifact() {
        throw new Error("disk full");
      },
      async readArtifact() {
        throw new Error("not found");
      },
    };
    const tool = createWebFetchTool({ fetcher, charLimit: 10_000, artifactStore: store });

    const outcome = await attemptAsync(() => tool.execute("call-1", { url: "https://example.com/page" }));
    expect(outcome.error).toBeUndefined();
    const text = (outcome.value?.content ?? []).map((part) => (part.type === "text" ? part.text : "")).join("");
    expect(text).toContain("Good page content about gardening tools");
  });
});
