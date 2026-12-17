import { describe, expect, it } from "vitest";
import { createMcpServerSettings } from "../../../src/mcp/settings";
import { createMcpToolsWithDiagnostics } from "../../../src/mcp/tools";
import type { WebFetcher } from "../../../src/tools/web-fetch";

/** A09-M11: discovery runs one server after the other, so one hung server holds up all of them. */

describe("A09-M11 hung MCP server", () => {
  it("A09-M11: does not delay discovery of the next server", async () => {
    const asked: string[] = [];
    const fetcher: WebFetcher = (request) => {
      asked.push(new URL(request.url).host);
      return new Promise(() => undefined);
    };
    const servers = ["hung.example.com", "other.example.com"].map((host, index) =>
      createMcpServerSettings({ id: `s${index}`, name: host, url: `https://${host}/mcp`, enabled: true }),
    );

    void createMcpToolsWithDiagnostics({ enabled: true, servers, proxyUrl: "", noProxy: "" }, fetcher);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(asked).toContain("other.example.com");
  });

  it("A09-M11: Stop aborts a hung discovery after the fetcher starts instead of waiting for its timeout", async () => {
    const controller = new AbortController();
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const servers = [
      createMcpServerSettings({ id: "s0", name: "hung.example.com", url: "https://hung.example.com/mcp", enabled: true }),
    ];
    const pending = createMcpToolsWithDiagnostics(
      { enabled: true, servers, proxyUrl: "", noProxy: "" },
      () => {
        started();
        return new Promise(() => undefined);
      },
      {},
      controller.signal,
    );
    await startedPromise;
    controller.abort();
    await expect(pending).rejects.toThrow(/Aborted/);
  });
});
