import { describe, expect, it } from "vitest";
import type { App, TFile } from "obsidian";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { createVaultTools } from "../../../src/tools/vault-tools";
import { ReadMemo } from "../../../src/vault/read-memo";
import { FakeApp } from "../../helpers/fake-vault";

/**
 * Tear trial, phase 2 (2026-12-11): ReadMemo staleness witnesses.
 * Verified live by reading src/vault/read-memo.ts + read tool wiring:
 * memo.has() keys on path+range only, checked before any mtime gate.
 * Existing coverage (vault-tools.test.ts) uses a different range after an
 * external edit, which the mtime path rescues; identical-range is untested.
 */

async function run(tool: AgentTool, params: unknown): Promise<{ text: string; details: Record<string, unknown> }> {
  const result = await tool.execute("call-1", params as never);
  const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
  return { text, details: result.details as Record<string, unknown> };
}

describe("read memo staleness (tear trial witnesses)", () => {
  // Live bug: external modify + identical-range re-read returns the
  // "already read" pointer instead of the new content.
  it.fails("an identical-range re-read after an external edit serves the new content", async () => {
    const fake = new FakeApp();
    await fake.vault.create("Note.md", "old one\nold two\nold three");
    const read = createVaultTools(fake as unknown as App, undefined, new ReadMemo()).find((t) => t.name === "read")!;
    const first = await run(read, { path: "Note.md", offset: 1, limit: 3 });
    expect(first.text).toContain("old one");
    await fake.vault.modify(fake.vault.getFileByPath("Note.md")!, "new one\nnew two\nnew three");
    const again = await run(read, { path: "Note.md", offset: 1, limit: 3 });
    expect(again.details.deduplicated).toBeFalsy();
    expect(again.text).toContain("new one");
    expect(again.text).not.toContain("old one");
  });

  // Live bug: set_properties is the one mutating tool wired without the
  // memo, so it never invalidates. After it changes frontmatter, an
  // identical-range re-read still returns the pointer.
  it.fails("a re-read after set_properties serves the new frontmatter", async () => {
    const fake = new FakeApp();
    const file = await fake.vault.create("Note.md", "---\nstatus: draft\n---\nbody line\n");
    // Minimal processFrontMatter over FakeVault.modify (bumps mtime, fires
    // no event — the subagent wiring has no modify listener either).
    (fake as unknown as { fileManager: unknown }).fileManager = {
      processFrontMatter: async (target: TFile, fn: (fm: Record<string, unknown>) => void) => {
        const fm: Record<string, unknown> = { status: "draft" };
        fn(fm);
        const lines = Object.entries(fm).map(([k, v]) => `${k}: ${String(v)}`);
        await fake.vault.modify(target, `---\n${lines.join("\n")}\n---\nbody line\n`);
      },
    };
    const app = fake as unknown as App;
    const memo = new ReadMemo();
    const tools = createVaultTools(app, undefined, memo);
    const read = tools.find((t) => t.name === "read")!;
    const setProperties = tools.find((t) => t.name === "set_properties")!;
    const first = await run(read, { path: "Note.md" });
    expect(first.text).toContain("status: draft");
    await run(setProperties, { path: "Note.md", properties: { status: "published" } });
    const again = await run(read, { path: "Note.md" });
    expect(again.details.deduplicated).toBeFalsy();
    expect(again.text).toContain("status: published");
    expect(file.path).toBe("Note.md");
  });
});
