import { describe, expect, it } from "vitest";
import { TFile, TFolder, type App } from "obsidian";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { AgentToolCallController, type ToolApprovalRequest } from "../../../src/agent/tool-call-controller";
import { SubagentRegistry, createSubagentTool } from "../../../src/tools/subagent-tool";
import type { Subagent } from "../../../src/agent/subagents";
import { createWebDownloadTool } from "../../../src/tools/web-download";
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
    getSettings: () => ({ ...DEFAULT_SETTINGS, openrouterApiKey: "k", approval: { perTool } }),
    recordApproval: (input) => void audits.push({ decision: input.decision, toolName: input.toolName }),
    confirmToolCall: async (request) => {
      requests.push(request);
      return { approved: true, remember: false };
    },
    getTools: () => tools,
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
      ["set_properties", { path: "a.md", properties: { a: 1 } }],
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
    ["write under a file", "write", { path: "a.md/child.md", content: "x" }],
    ["rename under a file", "rename", { path: "b.md", newPath: "a.md/b.md" }],
    ["set_properties on a missing note", "set_properties", { path: "nope.md", properties: { a: 1 } }],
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
      // A tool that throws throws the precheck's reason, and changes nothing.
      if (thrown) expect((thrown as Error).message).toContain(String(reason).split(".")[0]);
      expect(await vault.cachedRead(vault.getAbstractFileByPath("a.md") as TFile)).toBe("hello world");
      expect(JSON.stringify(vault.getAllLoadedFiles?.().map((f: { path: string }) => f.path).sort())).toBe(before);
    });
  }

  it("edit refuses a mixed batch at execute when the note changed after the precheck, and writes nothing", async () => {
    const { tools, vault } = await setup();
    const args = {
      path: "a.md",
      edits: [
        { oldText: "hello", newText: "bye" },
        { oldText: "world", newText: "earth" },
      ],
    };
    // Both edits match at precheck time, so the approval card can be shown.
    expect(await precheckOf(tools, "edit")?.(args)).toBeNull();
    // The user edits the note while the card waits: "world" is gone.
    await vault.modify(vault.getAbstractFileByPath("a.md") as TFile, "hello changed");
    const run = tools.find((t) => t.name === "edit")!;
    let thrown: unknown;
    try {
      await run.execute("c", args as never);
    } catch (error) {
      thrown = error;
    }
    // No partial write: the live content is exactly what the user left.
    expect(vault.contentOf("a.md")).toBe("hello changed");
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toContain("1 of 2 edit(s) cannot be applied to a.md");
  });

  it("edit applies to the live note when it changed after the precheck and every edit still matches", async () => {
    const { tools, vault } = await setup();
    const args = { path: "a.md", edits: [{ oldText: "hello", newText: "bye" }, { oldText: "world", newText: "earth" }] };
    expect(await precheckOf(tools, "edit")?.(args)).toBeNull();
    await vault.modify(vault.getAbstractFileByPath("a.md") as TFile, "hello brave world");
    await tools.find((t) => t.name === "edit")!.execute("c", args as never);
    expect(vault.contentOf("a.md")).toBe("bye brave earth");
  });
});

describe("tool precheck: the tools that had none (#593)", () => {
  it("a write or rename under a path whose parent is a file shows no card, and execute says the same", async () => {
    const { controller, requests, tools } = await setup();
    const write = await controller.beforeToolCall({ toolCall: { id: "p1", name: "write" }, args: { path: "a.md/child.md", content: "x" } });
    expect(write).toMatchObject({ block: true });
    expect(write?.reason).toContain("a.md is a file, not a folder");
    const rename = await controller.beforeToolCall({ toolCall: { id: "p2", name: "rename" }, args: { path: "b.md", newPath: "a.md/b.md" } });
    expect(rename).toMatchObject({ block: true });
    expect(rename?.reason).toContain("a.md is a file, not a folder");
    expect(requests).toHaveLength(0);
    const run = tools.find((tool) => tool.name === "write")!;
    await expect(run.execute("c", { path: "a.md/child.md", content: "x" } as never)).rejects.toThrow("a.md is a file, not a folder");
  });

  it("set_properties on a note that is not there shows no card; on a real note it asks", async () => {
    const { controller, requests } = await setup();
    const missing = await controller.beforeToolCall({ toolCall: { id: "p3", name: "set_properties" }, args: { path: "nope.md", properties: { a: 1 } } });
    expect(missing).toMatchObject({ block: true });
    expect(missing?.reason).toContain("nope.md");
    expect(requests).toHaveLength(0);
    const real = await controller.beforeToolCall({ toolCall: { id: "p4", name: "set_properties" }, args: { path: "a.md", properties: { a: 1 } } });
    expect(real).toBeUndefined();
    expect(requests).toHaveLength(1);
  });

  it("set_properties with the values the note has already shows no card and says so; any real change asks", async () => {
    const { controller, requests, vault } = await setup();
    await vault.create("p.md", "---\nstatus: active\nrank: 1\ntags:\n  - a\n  - b\n---\nText");
    let id = 0;
    const gate = (properties: Record<string, unknown>, path = "p.md") =>
      controller.beforeToolCall({ toolCall: { id: `np${id += 1}`, name: "set_properties" }, args: { path, properties } });
    for (const same of [{ status: "active" }, { status: "active", rank: 1, tags: ["a", "b"] }, { gone: null }]) {
      expect(await gate(same), JSON.stringify(same)).toMatchObject({ block: true, reason: "No change: p.md already has these properties." });
    }
    expect(requests).toHaveLength(0);
    // Another value, another type, another order, a deleted key, and one new value among old ones are all changes.
    const changes: Record<string, unknown>[] = [{ status: "done" }, { rank: "1" }, { tags: ["b", "a"] }, { status: null }, { status: "active", owner: "Ann" }];
    for (const change of changes) expect(await gate(change), JSON.stringify(change)).toBeUndefined();
    expect(requests).toHaveLength(changes.length);
    // Properties that cannot be read are not "the same": the tool says what is wrong.
    await vault.create("bad.md", "---\na: [1\n---\nText");
    expect((await gate({ b: null }, "bad.md"))?.reason ?? "").not.toContain("No change");
  });

  it("a download that cannot work shows no card and fetches nothing; a good one asks", async () => {
    const { controller, requests, vault } = await setup();
    await vault.create("have.pdf", "%PDF");
    const fetched: string[] = [];
    const download = createWebDownloadTool({
      app: { vault } as unknown as App,
      isIgnored: () => false,
      allowedHosts: "example.com",
      fetcher: async (request) => {
        fetched.push(request.url);
        return { status: 200, bytes: new Uint8Array([1]).buffer, headers: { "content-type": "application/pdf" } };
      },
    });
    const tools = [download as AgentTool];
    const gate = new AgentToolCallController({
      app: { vault } as unknown as App,
      getSettings: () => ({ ...DEFAULT_SETTINGS, openrouterApiKey: "k" }),
      recordApproval: () => undefined,
      confirmToolCall: async (request) => {
        requests.push(request);
        return { approved: true, remember: false };
      },
      getTools: () => tools,
      onUndoApplied: () => undefined,
      subagentRegistry: new SubagentRegistry(),
    });
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ url: "https://example.com/a.pdf", path: "have.pdf" }, "have.pdf already exists"],
      [{ url: "https://example.com/a.pdf", path: "a.md/x.pdf" }, "a.md is a file, not a folder"],
      [{ url: "https://example.com/a.exe", path: "x.exe" }, "download_file saves only"],
      [{ url: "https://other.org/a.pdf", path: "x.pdf" }, "Blocked by allowlist: other.org"],
    ];
    for (const [args, reason] of cases) {
      const decision = await gate.beforeToolCall({ toolCall: { id: `d-${reason}`, name: "download_file" }, args });
      expect(decision?.reason, JSON.stringify(args)).toContain(reason);
    }
    expect(requests).toHaveLength(0);
    expect(fetched).toEqual([]);
    expect(await gate.beforeToolCall({ toolCall: { id: "d-ok", name: "download_file" }, args: { url: "https://example.com/a.pdf", path: "x.pdf" } })).toBeUndefined();
    expect(requests).toHaveLength(1);
    expect(fetched).toEqual([]);
    void controller;
  });

  it("a dispatch to an unknown agent is the model's mistake: the reason, no card, no 'denied' record", async () => {
    const audits: string[] = [];
    const requests: ToolApprovalRequest[] = [];
    const registry = new SubagentRegistry();
    const writer = { name: "writer", description: "w", systemPrompt: "", toolAllowlist: ["write"] } as unknown as Subagent;
    const subagent = createSubagentTool({ getSubagents: () => [writer], createChildAgent: () => { throw new Error("must not start"); }, registry });
    const controller = new AgentToolCallController({
      app: { vault: new FakeVault() } as unknown as App,
      // An Ask row on `subagent` would show a card for any dispatch: the precheck must answer first.
      getSettings: () => ({ ...DEFAULT_SETTINGS, openrouterApiKey: "k", approval: { perTool: { subagent: "ask" } } }),
      recordApproval: (input) => void audits.push(input.decision),
      confirmToolCall: async (request) => {
        requests.push(request);
        return { approved: true, remember: false };
      },
      getTools: () => [subagent as AgentTool],
      onUndoApplied: () => undefined,
      subagentRegistry: registry,
    });
    const decision = await controller.beforeToolCall({ toolCall: { id: "s1", name: "subagent" }, args: { agent: "missing", task: "x" } });
    expect(decision).toMatchObject({ block: true, reason: 'subagent: unknown agent "missing". Available: writer.' });
    const ghost = await controller.beforeToolCall({ toolCall: { id: "s2", name: "subagent" }, args: { action: "continue", id: "ghost", task: "x" } });
    expect(ghost?.reason).toContain('no child with id "ghost"');
    expect(requests).toHaveLength(0);
    expect(audits).toEqual([]);
    // A known agent still reaches the Ask row's card.
    expect(await controller.beforeToolCall({ toolCall: { id: "s3", name: "subagent" }, args: { agent: "writer", task: "x" } })).toBeUndefined();
    expect(requests).toHaveLength(1);
  });
});
