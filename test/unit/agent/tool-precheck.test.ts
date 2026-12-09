import { describe, expect, it } from "vitest";
import { TFile, TFolder, type App } from "obsidian";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { AgentToolCallController, type ToolApprovalRequest } from "../../../src/agent/tool-call-controller";
import { SubagentRegistry } from "../../../src/tools/subagent-tool";
import { createVaultTools } from "../../../src/tools/vault-tools";
import { DEFAULT_SETTINGS } from "../../../src/settings-schema";
import { FakeVault } from "../../helpers/fake-vault";

type Prechecked = AgentTool & { precheck?: (args: unknown) => Promise<string | null> | string | null };
const precheckOf = (tools: AgentTool[], name: string) => (tools.find((tool) => tool.name === name) as Prechecked | undefined)?.precheck;

async function setup(perTool: Record<string, "allow" | "ask" | "deny"> = {}) {
  const vault = new FakeVault() as FakeVault & { getFolderByPath: (path: string) => TFolder | null };
  vault.getFolderByPath = (path) => {
    const entry = vault.getAbstractFileByPath(path);
    return entry instanceof TFolder ? entry : null;
  };
  const app = { vault, fileManager: { trashFile: async (file: TFile) => vault.trash(file) } } as unknown as App;
  await vault.create("a.md", "hello world");
  await vault.create("b.md", "other");
  await vault.create("dup.md", "alpha\nalpha\n");
  await vault.createFolder("full");
  await vault.create("full/x.md", "x");
  const audits: Array<{ decision: string; toolName: string }> = [];
  const tools: AgentTool[] = createVaultTools(app);
  const requests: ToolApprovalRequest[] = [];
  const controller = new AgentToolCallController({
    app,
    getSettings: () => ({ ...DEFAULT_SETTINGS, openrouterApiKey: "k", approval: { mutating: "ask", perTool } }),
    recordApproval: (input) => void audits.push({ decision: input.decision, toolName: input.toolName }),
    confirmToolCall: async (request) => {
      requests.push(request);
      return { approved: true, remember: false };
    },
    getTools: () => tools,
    getSubagents: () => [],
    onUndoApplied: () => undefined,
    subagentRegistry: new SubagentRegistry(),
  });
  return { tools, controller, requests, audits, vault };
}

describe("tool precheck: a call that cannot work shows no approval card", () => {
  it("rename onto an existing file", async () => {
    const { controller, requests } = await setup();
    const decision = await controller.beforeToolCall({ toolCall: { id: "1", name: "rename" }, args: { path: "a.md", newPath: "b.md" } });
    expect(decision).toMatchObject({ block: true });
    expect(decision?.reason).toContain("Something already exists at b.md");
    expect(requests).toHaveLength(0);
  });

  it("delete of a path that is not there", async () => {
    const { controller, requests } = await setup();
    const decision = await controller.beforeToolCall({ toolCall: { id: "2", name: "delete" }, args: { path: "nope.md" } });
    expect(decision).toMatchObject({ block: true });
    expect(decision?.reason).toContain("File or folder not found: nope.md");
    expect(requests).toHaveLength(0);
  });

  it("edit where no oldText matches, and a mixed batch refuses whole (no card without a diff)", async () => {
    const { controller, requests } = await setup();
    const none = await controller.beforeToolCall({
      toolCall: { id: "3", name: "edit" },
      args: { path: "a.md", edits: [{ oldText: "missing", newText: "x" }] },
    });
    expect(none).toMatchObject({ block: true });
    expect(none?.reason).toContain("None of the 1 edit(s) can be applied to a.md");
    // The reason never quotes note text (no "closest line" hint reaches the audit log or the model unwrapped).
    expect(none?.reason).not.toContain("hello world");
    expect(requests).toHaveLength(0);
    const mixed = await controller.beforeToolCall({
      toolCall: { id: "4", name: "edit" },
      args: { path: "a.md", edits: [{ oldText: "missing", newText: "x" }, { oldText: "hello", newText: "bye" }] },
    });
    expect(mixed).toMatchObject({ block: true });
    expect(mixed?.reason).toContain("1 of 2 edit(s) cannot be applied to a.md");
    expect(mixed?.reason).toContain("fix the edits and retry");
    expect(mixed?.reason).not.toContain("hello world");
    expect(requests).toHaveLength(0);
  });

  it("a call that can work still asks, and a prechecked tool never changes the vault", async () => {
    const { controller, requests, tools, vault } = await setup();
    const snapshot = () =>
      vault
        .getAllLoadedFiles()
        .map((entry) => `${entry.path}=${entry instanceof TFile ? vault.contentOf(entry.path) : "/"}`)
        .sort();
    const before = snapshot();
    const ok = await controller.beforeToolCall({ toolCall: { id: "5", name: "rename" }, args: { path: "a.md", newPath: "c.md" } });
    expect(ok).toBeUndefined();
    expect(requests).toHaveLength(1);
    // Every precheck that passes reads only: the vault is the same before the approval card.
    const workingCalls: Array<[string, unknown]> = [
      ["write", { path: "new.md", content: "x" }],
      ["edit", { path: "a.md", edits: [{ oldText: "hello", newText: "bye" }] }],
      ["rename", { path: "a.md", newPath: "c.md" }],
      ["delete", { path: "b.md" }],
    ];
    const withPrecheck = tools.filter((tool) => precheckOf(tools, tool.name)).map((tool) => tool.name).sort();
    expect(withPrecheck).toEqual(workingCalls.map(([name]) => name).sort());
    for (const [name, args] of workingCalls) {
      expect(await precheckOf(tools, name)?.(args), name).toBeNull();
      expect(snapshot(), name).toEqual(before);
    }
  });

  it("tools without a precheck are left alone", async () => {
    const { tools } = await setup();
    expect(precheckOf(tools, "read")).toBeUndefined();
  });
});

describe("tool precheck: papercuts", () => {
  it("delete of a non-empty folder without recursive shows no card; with recursive it asks", async () => {
    const { controller, requests } = await setup();
    const refused = await controller.beforeToolCall({ toolCall: { id: "10", name: "delete" }, args: { path: "full" } });
    expect(refused).toMatchObject({ block: true });
    expect(refused?.reason).toContain("Folder not empty: full (1 item)");
    expect(requests).toHaveLength(0);
    const ok = await controller.beforeToolCall({ toolCall: { id: "11", name: "delete" }, args: { path: "full", recursive: true } });
    expect(ok).toBeUndefined();
    expect(requests).toHaveLength(1);
  });

  it("write onto a folder shows no card", async () => {
    const { controller, requests } = await setup();
    const refused = await controller.beforeToolCall({ toolCall: { id: "12", name: "write" }, args: { path: "full", content: "x" } });
    expect(refused).toMatchObject({ block: true });
    expect(refused?.reason).toContain("a folder exists at full");
    expect(requests).toHaveLength(0);
  });

  it("an edit that cannot apply says why, without the false claim that the text is absent", async () => {
    const { controller } = await setup();
    const twice = await controller.beforeToolCall({ toolCall: { id: "13", name: "edit" }, args: { path: "dup.md", edits: [{ oldText: "alpha", newText: "beta" }] } });
    expect(twice?.reason).toContain("more than once");
    expect(twice?.reason).not.toContain("alpha");
    const same = await controller.beforeToolCall({ toolCall: { id: "14", name: "edit" }, args: { path: "a.md", edits: [{ oldText: "hello", newText: "hello" }] } });
    expect(same?.reason).toContain("no change");
    const missing = await controller.beforeToolCall({ toolCall: { id: "15", name: "edit" }, args: { path: "a.md", edits: [{ oldText: "zzz", newText: "y" }] } });
    expect(missing?.reason).toContain("not found");
    expect(missing?.reason).not.toContain("zzz");
  });

  it("an edit with no edits shows no card (the tool would refuse it)", async () => {
    const { controller, requests } = await setup();
    const refused = await controller.beforeToolCall({ toolCall: { id: "18", name: "edit" }, args: { path: "a.md", edits: [] } });
    expect(refused).toMatchObject({ block: true });
    expect(refused?.reason).toContain("At least one edit is required");
    expect(requests).toHaveLength(0);
  });

  it("a tool set to Deny answers with the policy, not with what exists (Deny wins)", async () => {
    const { controller, requests } = await setup({ delete: "deny" });
    const decision = await controller.beforeToolCall({ toolCall: { id: "16", name: "delete" }, args: { path: "nope.md" } });
    expect(decision).toMatchObject({ block: true });
    expect(decision?.reason).not.toContain("not found");
    expect(requests).toHaveLength(0);
  });

  it("a refused call is the model's mistake: no 'denied' approval record (the row must not say 'Blocked by your settings')", async () => {
    const { controller, audits } = await setup();
    await controller.beforeToolCall({ toolCall: { id: "17", name: "delete" }, args: { path: "nope.md" } });
    expect(audits).toEqual([]);
  });
});

describe("tool precheck and execute agree", () => {
  const cases: Array<[string, string, Record<string, unknown>]> = [
    ["rename onto an existing file", "rename", { path: "a.md", newPath: "b.md" }],
    ["delete of a missing path", "delete", { path: "nope.md" }],
    ["delete of a non-empty folder", "delete", { path: "full" }],
    ["write onto a folder", "write", { path: "full", content: "x" }],
    ["edit that cannot apply", "edit", { path: "a.md", edits: [{ oldText: "zzz", newText: "y" }] }],
  ];
  for (const [name, tool, args] of cases) {
    it(`${name}: the precheck refuses, and execute changes nothing`, async () => {
      const { tools, vault } = await setup();
      const reason = await precheckOf(tools, tool)?.(args);
      expect(reason, "the precheck must refuse").toBeTruthy();
      const before = JSON.stringify(vault.getAllLoadedFiles?.().map((f: { path: string }) => f.path).sort());
      const run = tools.find((t) => t.name === tool)!;
      let thrown: unknown;
      try {
        await run.execute("c", args as never);
      } catch (error) {
        thrown = error;
      }
      // A tool that throws throws the precheck's reason; an edit that applies nothing returns, and changes nothing.
      if (thrown) expect((thrown as Error).message).toContain(String(reason).split(".")[0]);
      expect(await vault.cachedRead(vault.getAbstractFileByPath("a.md") as TFile)).toBe("hello world");
      expect(JSON.stringify(vault.getAllLoadedFiles?.().map((f: { path: string }) => f.path).sort())).toBe(before);
    });
  }
});
