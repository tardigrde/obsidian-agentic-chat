import { describe, expect, it } from "vitest";
import type { App } from "obsidian";
import { FakeVault } from "../../helpers/fake-vault";
import { createWriteTool } from "../../../src/tools/vault/write-tools";

/**
 * M3: a `write` approval card previews against a snapshot. If the note changes
 * while the card waits (the user edits it, possibly in another pane while a
 * background-tab approval waits), Allow must not silently replace the unseen
 * intervening edits. The `edit` tool already refuses whole batches in this
 * situation (write-tools.ts execute for edit); `write` must not lose the data.
 */
describe("M3: write after an intervening edit", () => {
  it.fails("A02-M3: does not overwrite edits that landed after the preview snapshot", async () => {
    const vault = new FakeVault();
    await vault.createFolder("Notes");
    const file = await vault.create("Notes/Note.md", "v1 snapshot text");
    const app = { vault } as unknown as App;
    const tool = createWriteTool(app, () => false);
    // The approval card is built from the precheck, which is where the preview snapshot is taken.
    await (tool as { precheck?: (args: unknown) => Promise<unknown> }).precheck?.({ path: "Notes/Note.md", content: "agent replacement" });

    // The user edits the same note while the approval card waits.
    await vault.modify(file, "user intervening edit");

    await expect(tool.execute("call-1", { path: "Notes/Note.md", content: "agent replacement" })).rejects.toThrow();
    expect(vault.contentOf("Notes/Note.md")).toBe("user intervening edit");
  });
});
