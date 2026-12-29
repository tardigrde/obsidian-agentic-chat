import { afterEach, describe, expect, it } from "vitest";
import { replayTextTurn } from "../../src/agent/replay-stream";
import { mountChatView, settle, type MountedChatView } from "./support/mount-chat-view";

/**
 * U4 #17: `/doctor` in the real view. The panel opens with its status, then
 * the essentials and closed sections; the session file gets a small
 * `diagnostics` entry.
 */

let ui: MountedChatView;

afterEach(async () => {
  await ui?.close();
});

describe("/doctor (U4 #17)", () => {
  it("shows the status first, closed sections with counts, and saves a diagnostics entry", async () => {
    ui = await mountChatView({ turns: [replayTextTurn("hello")] });
    await ui.send("hi");
    await ui.idle();
    await ui.send("/doctor");
    await settle();

    for (let index = 0; index < 5 && !ui.$(".agentic-chat-doctor"); index += 1) await settle();
    const panel = ui.$(".agentic-chat-doctor");
    expect(panel).not.toBeNull();
    expect(panel?.querySelector(":scope > details > summary")?.textContent).toMatch(/^Doctor · (✅ All OK|⚠️ \d+ problems?|❌ \d+ problems?)$/);
    const sections = Array.from(panel?.querySelectorAll<HTMLDetailsElement>("details.agentic-chat-doctor-section") ?? []);
    expect(sections.map((section) => section.querySelector("summary")?.textContent?.split(" · ")[0])).toEqual([
      "Session and cost",
      "Model capabilities",
      "Plugins",
      "MCP",
      "Tools",
      "Debug",
    ]);
    // Folded by default: tool names and raw event names are inside, not on the page.
    expect(sections.every((section) => !section.open)).toBe(true);
    expect(panel?.querySelector(".agentic-chat-doctor-essentials")?.textContent).toContain("Cost");

    const { files } = await ui.adapter.list("sessions");
    const lines = (await ui.adapter.read(files[0])).trim().split("\n");
    const entries = lines.map((line) => JSON.parse(line) as { type?: string; summary?: { status?: string; problems?: unknown[]; counts?: { messages?: number } } });
    const diagnostics = entries.filter((entry) => entry.type === "diagnostics");
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].summary?.counts?.messages).toBe(2);
    expect(["ok", "warn", "error"]).toContain(diagnostics[0].summary?.status);
    expect(Array.isArray(diagnostics[0].summary?.problems)).toBe(true);
  });

  it("does not render or record /doctor diagnostics into another tab after a tab switch", async () => {
    ui = await mountChatView({ turns: [replayTextTurn("hello")] });
    await ui.send("hi");
    await ui.idle();

    let releaseReload!: () => void;
    const reloadGate = new Promise<void>((resolve) => {
      releaseReload = resolve;
    });
    const pluginService = ui.plugin.pluginService;
    const originalReload = pluginService.reload.bind(pluginService);
    pluginService.reload = async () => {
      await reloadGate;
      return originalReload();
    };

    const run = ui.send("/doctor");
    await settle();
    // Switch to a brand-new tab while /doctor is waiting on plugin reload.
    ui.$<HTMLButtonElement>('[data-ac="tab-add"]')?.click();
    await settle();

    releaseReload();
    await run;
    await settle(20);

    // Tab 2 must not get Tab 1's doctor panel.
    expect(ui.$(".agentic-chat-doctor")).toBeNull();
    // Tab 1's session file gets Tab 1's diagnostics entry (2 messages); Tab 2's session file must get none.
    const { files } = await ui.adapter.list("sessions");
    const parsed = await Promise.all(
      files.map(async (file) =>
        (await ui.adapter.read(file))
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { type?: string; summary?: { counts?: { messages?: number } } }),
      ),
    );
    const diagnostics = parsed.flat().filter((entry) => entry.type === "diagnostics");
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].summary?.counts?.messages).toBe(2);
  });

  it("handles view close while /doctor is waiting on plugin reload without errors", async () => {
    ui = await mountChatView({ turns: [replayTextTurn("hello")] });
    await ui.send("hi");
    await ui.idle();

    let releaseReload!: () => void;
    const reloadGate = new Promise<void>((resolve) => {
      releaseReload = resolve;
    });
    const pluginService = ui.plugin.pluginService;
    const originalReload = pluginService.reload.bind(pluginService);
    pluginService.reload = async () => {
      await reloadGate;
      return originalReload();
    };

    const run = ui.send("/doctor");
    await settle();
    await ui.close();

    releaseReload();
    await expect(run).resolves.toBeUndefined();
    expect(ui.$(".agentic-chat-doctor")).toBeNull();
  });
});
