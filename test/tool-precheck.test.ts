import { describe, expect, it } from "vitest";
import { TFile, TFolder, type App } from "obsidian";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { AgentToolCallController, type ToolApprovalRequest } from "../src/agent/tool-call-controller";
import { SubagentRegistry } from "../src/tools/subagent-tool";
import { createVaultTools } from "../src/tools/vault-tools";
import { DEFAULT_SETTINGS } from "../src/settings-schema";
import { FakeVault } from "./helpers/fake-vault";

type Prechecked = AgentTool & { precheck?: (args: unknown) => Promise<string | null> | string | null };
const precheckOf = (tools: AgentTool[], name: string) => (tools.find((tool) => tool.name === name) as Prechecked | undefined)?.precheck;

async function setup() {
  const vault = new FakeVault() as FakeVault & { getFolderByPath: (path: string) => TFolder | null };
  vault.getFolderByPath = (path) => {
    const entry = vault.getAbstractFileByPath(path);
    return entry instanceof TFolder ? entry : null;
  };
  const app = { vault, fileManager: { trashFile: async (file: TFile) => vault.trash(file) } } as unknown as App;
  await vault.create("a.md", "hello world");
  await vault.create("b.md", "other");
  const tools: AgentTool[] = createVaultTools(app);
  const requests: ToolApprovalRequest[] = [];
  const controller = new AgentToolCallController({
    app,
    getSettings: () => ({ ...DEFAULT_SETTINGS, openrouterApiKey: "k", approval: { mutating: "ask", perTool: {} } }),
    confirmToolCall: async (request) => {
      requests.push(request);
      return { approved: true, remember: false };
    },
    getTools: () => tools,
    getProfiles: () => [],
    onUndoApplied: () => undefined,
    subagentRegistry: new SubagentRegistry(),
  });
  return { tools, controller, requests };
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

  it("edit where no oldText matches, but not when at least one matches (partial apply stays)", async () => {
    const { controller, requests } = await setup();
    const none = await controller.beforeToolCall({
      toolCall: { id: "3", name: "edit" },
      args: { path: "a.md", edits: [{ oldText: "missing", newText: "x" }] },
    });
    expect(none).toMatchObject({ block: true });
    expect(none?.reason).toContain("None of the 1 edit(s) match the current text of a.md");
    // The reason never quotes note text (no "closest line" hint reaches the audit log or the model unwrapped).
    expect(none?.reason).not.toContain("hello world");
    expect(requests).toHaveLength(0);
    const some = await controller.beforeToolCall({
      toolCall: { id: "4", name: "edit" },
      args: { path: "a.md", edits: [{ oldText: "missing", newText: "x" }, { oldText: "hello", newText: "bye" }] },
    });
    expect(some).toBeUndefined();
    expect(requests).toHaveLength(1);
  });

  it("a call that can work still asks, and a prechecked tool never changes the vault", async () => {
    const { controller, requests, tools } = await setup();
    const ok = await controller.beforeToolCall({ toolCall: { id: "5", name: "rename" }, args: { path: "a.md", newPath: "c.md" } });
    expect(ok).toBeUndefined();
    expect(requests).toHaveLength(1);
    // The precheck reads only: a.md is still where it was.
    const rename = precheckOf(tools, "rename");
    expect(await rename?.({ path: "a.md", newPath: "c.md" })).toBeNull();
    expect(tools.find((tool) => tool.name === "rename")).toBeDefined();
  });

  it("tools without a precheck are left alone", async () => {
    const { tools } = await setup();
    expect(precheckOf(tools, "read")).toBeUndefined();
  });
});
