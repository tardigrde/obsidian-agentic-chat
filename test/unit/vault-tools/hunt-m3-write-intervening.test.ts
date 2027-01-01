import { describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import { FakeVault } from "../../helpers/fake-vault";
import { createWriteTool } from "../../../src/tools/vault/write-tools";
import { ReadMemo } from "../../../src/vault/read-memo";

/**
 * M3: a `write` approval card previews against a snapshot. If the note changes
 * while the card waits (the user edits it, possibly in another pane while a
 * background-tab approval waits), Allow must not silently replace the unseen
 * intervening edits. The `edit` tool already refuses whole batches in this
 * situation (write-tools.ts execute for edit); `write` must not lose the data.
 */
describe("M3: write after an intervening edit", () => {
  it("A02-M3: does not overwrite edits that landed after the preview snapshot", async () => {
    const vault = new FakeVault();
    await vault.createFolder("Notes");
    const file = await vault.create("Notes/Note.md", "v1 snapshot text");
    const app = { vault } as unknown as App;
    const tool = createWriteTool(app, () => false);
    // The approval card is built from the precheck, which is where the preview snapshot is taken.
    await (tool as { precheck?: (args: unknown, callId?: string) => Promise<unknown> }).precheck?.({ path: "Notes/Note.md", content: "agent replacement" }, "call-1");

    // The user edits the same note while the approval card waits.
    await vault.modify(file, "user intervening edit");

    await expect(tool.execute("call-1", { path: "Notes/Note.md", content: "agent replacement" })).rejects.toThrow();
    expect(vault.contentOf("Notes/Note.md")).toBe("user intervening edit");
  });

  it("A02-M3: the refusal tells the model to read again and invalidates the read memo", async () => {
    const vault = new FakeVault();
    await vault.createFolder("Notes");
    const file = await vault.create("Notes/Note.md", "v1 snapshot text");
    const app = { vault } as unknown as App;
    const memo = new ReadMemo();
    const invalidated = vi.spyOn(memo, "invalidate");
    const tool = createWriteTool(app, () => false, memo);
    await tool.precheck?.({ path: "Notes/Note.md", content: "agent replacement" }, "call-1");
    await vault.modify(file, "user intervening edit");

    await expect(tool.execute("call-1", { path: "Notes/Note.md", content: "agent replacement" })).rejects.toThrow(
      /changed since the approval preview\. Read the file again/,
    );
    expect(invalidated).toHaveBeenCalledWith("Notes/Note.md");
  });

  it("A02-M3: two calls on one file keep their own preview snapshots", async () => {
    const vault = new FakeVault();
    await vault.createFolder("Notes");
    const file = await vault.create("Notes/Note.md", "v1 snapshot text");
    const app = { vault } as unknown as App;
    const tool = createWriteTool(app, () => false);
    // Same path and content for both calls: only the call id separates them.
    await tool.precheck?.({ path: "Notes/Note.md", content: "agent replacement" }, "call-1");
    await vault.modify(file, "user intervening edit");
    await tool.precheck?.({ path: "Notes/Note.md", content: "agent replacement" }, "call-2");

    // call-2 previewed the user's edit and runs first: it must use its own snapshot.
    await tool.execute("call-2", { path: "Notes/Note.md", content: "agent replacement" });
    expect(vault.contentOf("Notes/Note.md")).toBe("agent replacement");

    // call-1 previewed the old text: it must refuse, not consume call-2's snapshot.
    await expect(tool.execute("call-1", { path: "Notes/Note.md", content: "agent replacement" })).rejects.toThrow(
      /changed since the approval preview/,
    );
  });

  it("A02-M3: a file created between preview and write is not overwritten", async () => {
    const vault = new FakeVault();
    await vault.createFolder("Notes");
    const app = { vault } as unknown as App;
    const tool = createWriteTool(app, () => false);
    await tool.precheck?.({ path: "Notes/New.md", content: "agent replacement" }, "call-1");
    await vault.create("Notes/New.md", "user created it");

    await expect(tool.execute("call-1", { path: "Notes/New.md", content: "agent replacement" })).rejects.toThrow(
      /changed since the approval preview/,
    );
    expect(vault.contentOf("Notes/New.md")).toBe("user created it");
  });

  it("A02-M3: a file deleted between preview and write is not recreated silently", async () => {
    const vault = new FakeVault();
    await vault.createFolder("Notes");
    const file = await vault.create("Notes/Note.md", "v1 snapshot text");
    const app = { vault } as unknown as App;
    const tool = createWriteTool(app, () => false);
    await tool.precheck?.({ path: "Notes/Note.md", content: "agent replacement" }, "call-1");
    await vault.trash(file);

    await expect(tool.execute("call-1", { path: "Notes/Note.md", content: "agent replacement" })).rejects.toThrow(
      /changed since the approval preview/,
    );
    expect(vault.contentOf("Notes/Note.md")).toBeUndefined();
  });

  it("A02-M3: a call with no preview (auto-allow) still writes", async () => {
    const vault = new FakeVault();
    await vault.createFolder("Notes");
    await vault.create("Notes/Note.md", "v1 snapshot text");
    const app = { vault } as unknown as App;
    const tool = createWriteTool(app, () => false);

    await tool.execute("call-1", { path: "Notes/Note.md", content: "agent replacement" });
    expect(vault.contentOf("Notes/Note.md")).toBe("agent replacement");
  });

  it("A02-M3: a child write refuses when its precheck ran on the parent instance", async () => {
    // Production shape: a child's calls go through the parent controller, so
    // the precheck records on the parent write tool while the child executes
    // its own instance. Both instances share one preview store.
    const vault = new FakeVault();
    await vault.createFolder("Notes");
    const file = await vault.create("Notes/Note.md", "v1 snapshot text");
    const app = { vault } as unknown as App;
    const previews = new Map<string, string | null>();
    const parentTool = createWriteTool(app, () => false, undefined, undefined, previews);
    const childTool = createWriteTool(app, () => false, undefined, undefined, previews);
    await parentTool.precheck?.({ path: "Notes/Note.md", content: "agent replacement" }, "call-1");
    await vault.modify(file, "user intervening edit");

    await expect(childTool.execute("call-1", { path: "Notes/Note.md", content: "agent replacement" })).rejects.toThrow(
      /changed since the approval preview/,
    );
    expect(vault.contentOf("Notes/Note.md")).toBe("user intervening edit");
  });

  it("SON-5: a call-id-only discard drops a preview left when the call never ran", async () => {
    const vault = new FakeVault();
    await vault.createFolder("Notes");
    await vault.create("Notes/Note.md", "v1 snapshot text");
    const app = { vault } as unknown as App;
    const previews = new Map<string, string | null>();
    const tool = createWriteTool(app, () => false, undefined, undefined, previews);
    await tool.precheck?.({ path: "Notes/Note.md", content: "agent replacement" }, "call-1");
    expect(previews.size).toBe(1);
    tool.discardPrecheck?.(undefined, "call-1");
    expect(previews.size).toBe(0);
  });

  it("A02-M3: a discarded preview (denied card) does not poison the next identical write", async () => {
    const vault = new FakeVault();
    await vault.createFolder("Notes");
    const file = await vault.create("Notes/Note.md", "v1 snapshot text");
    const app = { vault } as unknown as App;
    const tool = createWriteTool(app, () => false);
    await tool.precheck?.({ path: "Notes/Note.md", content: "agent replacement" }, "call-1");
    // The gate blocks the call (deny or Stop): the controller discards the preview.
    tool.discardPrecheck?.({ path: "Notes/Note.md", content: "agent replacement" }, "call-1");
    await vault.modify(file, "user intervening edit");

    // The model retries the same write; its fresh preview sees the new text.
    await tool.precheck?.({ path: "Notes/Note.md", content: "agent replacement" }, "call-2");
    await tool.execute("call-2", { path: "Notes/Note.md", content: "agent replacement" });
    expect(vault.contentOf("Notes/Note.md")).toBe("agent replacement");
  });
});

describe("line ends of a note that write replaces", () => {
  // The model never sees "\r": `read` gives plain lines, so its text has only "\n".
  it.each([
    ["keeps the Windows line ends", "a\r\nb\r\n", "a\nc\n", "a\r\nc\r\n"],
    ["leaves a note with plain line ends alone", "a\nb\n", "a\nc\n", "a\nc\n"],
    ["does not guess for a note with both", "a\r\nb\n", "a\nc\n", "a\nc\n"],
  ])("%s, also for the same write twice", async (_name, before, content, after) => {
    const vault = new FakeVault();
    await vault.create("Note.md", before);
    const tool = createWriteTool({ vault } as unknown as App, () => false);
    const args = { path: "Note.md", content };
    await tool.precheck?.(args, "call-1");
    await tool.precheck?.(args, "call-2");
    await tool.execute("call-1", args);
    await tool.execute("call-2", args);
    expect(vault.contentOf("Note.md")).toBe(after);
  });
});

describe("RW-4: two identical writes in one batch", () => {
  it.each([["an existing note", "old"], ["a new note", null]])("both succeed for %s", async (_name, before) => {
    const vault = new FakeVault();
    await vault.createFolder("Notes");
    if (before !== null) await vault.create("Notes/Note.md", before);
    const tool = createWriteTool({ vault } as unknown as App, () => false);
    const args = { path: "Notes/Note.md", content: "same text" };
    await tool.precheck?.(args, "call-1");
    await tool.precheck?.(args, "call-2");
    await tool.execute("call-1", args);
    await tool.execute("call-2", args);
    expect(vault.contentOf("Notes/Note.md")).toBe("same text");
  });
});
