import { afterEach, describe, expect, it, vi } from "vitest";
import { MarkdownRenderer, type App } from "obsidian";
import { ActivityLine } from "../../src/ui/activity-line";
import { AssistantBubble } from "../../src/ui/assistant-bubble";
import { fixupRenderedAssistantImages, sanitizeRemoteImages } from "../../src/ui/assistant-markdown";

class NoopResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const app = {
  workspace: { getActiveFile: () => null },
  metadataCache: { getFirstLinkpathDest: () => null },
  vault: { getFileByPath: () => null, getResourcePath: () => "" },
} as unknown as App;

describe("A02-M7 remote images need Web access", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("sanitizes remote markdown images when Web access is off", () => {
    const markdown =
      "See ![diagram](https://tracker.example/a.png) and ![local](vault.png).\n\n<img src=\"https://tracker.example/b.png\">";
    const safe = sanitizeRemoteImages(markdown);
    expect(safe).not.toContain("tracker.example");
    expect(safe).toContain("Web access is off");
    expect(safe).toContain("vault.png");
  });

  it("removes remote image reference definitions with brackets and indentation", () => {
    const markdown = '[a]: https://tracker.example/a.png\n  [b]: <https://tracker.example/b.png>\n[c]: vault.png\n';
    const safe = sanitizeRemoteImages(markdown);
    expect(safe).not.toContain("tracker.example");
    expect(safe).toContain("[c]: vault.png");
  });

  it("removes a remote reference definition whose destination is on the next line", () => {
    const safe = sanitizeRemoteImages("[a]:\n  https://tracker.example/a.png\n\n[c]: vault.png\n");
    expect(safe).not.toContain("tracker.example");
    expect(safe).toContain("[c]: vault.png");
  });

  it("removes external img srcs during DOM fixup when remote images are refused", () => {
    const root = document.createElement("div");
    const img = document.createElement("img");
    img.setAttribute("src", "https://tracker.example/a.png");
    root.append(img);
    fixupRenderedAssistantImages(root, app, "", false);
    expect(img.getAttribute("src")).toBeNull();
    expect(img.getAttribute("alt")).toContain("Web access is off");
  });

  it("does not hand a remote image URL to the renderer with Web access off", async () => {
    vi.stubGlobal("ResizeObserver", NoopResizeObserver);
    vi.stubGlobal("requestAnimationFrame", () => 1);
    vi.stubGlobal("cancelAnimationFrame", () => {});
    let rendered = "";
    vi.spyOn(MarkdownRenderer, "render").mockImplementation(async (_app, markdown) => {
      rendered = markdown;
    });
    const parent = document.createElement("div");
    const bubble = new AssistantBubble(parent, new ActivityLine(parent, { live: false }));
    await bubble.finalizeText("![x](https://tracker.example/p.png)", app, {} as never, { allowRemoteImages: false });
    expect(rendered).not.toContain("tracker.example");
    expect(rendered).toContain("Web access is off");
    bubble.dispose();
  });
});
