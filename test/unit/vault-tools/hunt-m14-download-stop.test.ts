import { describe, expect, it } from "vitest";
import type { App } from "obsidian";
import { createWebDownloadTool } from "../../../src/tools/web-download";
import { FakeApp } from "../../helpers/fake-vault";

describe("M14 download_file stop in pre-create window", () => {
  it("does not write when Stop lands after the fetch, during the second path check", async () => {
    const app = new FakeApp() as FakeApp & App;
    const saved = new Map<string, ArrayBuffer>();
    Object.assign(app.vault, {
      createBinary: async (path: string, data: ArrayBuffer) => {
        saved.set(path, data);
        return await app.vault.create(path, "");
      },
    });
    const controller = new AbortController();
    const originalExists = app.vault.adapter.exists.bind(app.vault.adapter);
    let targetChecks = 0;
    app.vault.adapter.exists = async (path: string): Promise<boolean> => {
      if (path === "a.pdf") {
        targetChecks += 1;
        if (targetChecks === 2) controller.abort();
      }
      return originalExists(path);
    };
    const tool = createWebDownloadTool({
      app,
      isIgnored: () => false,
      fetcher: async () => ({
        status: 200,
        bytes: new Uint8Array([1, 2, 3]).buffer,
        headers: { "content-type": "application/pdf" },
      }),
    });

    await expect(
      tool.execute("call-1", { url: "https://example.com/a.pdf", path: "a.pdf" }, controller.signal),
    ).rejects.toThrow(/Aborted/);
    expect(saved.size).toBe(0);
  });
});
