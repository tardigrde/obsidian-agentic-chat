import { describe, expect, it } from "vitest";
import { TFile, TFolder, type App } from "obsidian";
import { createVaultTools } from "../../../src/tools/vault-tools";
import { createPrivateMatcher, isUnindexablePath } from "../../../src/vault/private-rules";
import { createMcpServerState } from "../../../src/mcp/settings";
import { reconcileMovedMcpServers } from "../../../src/mcp/server-state";
import { mergeSettings } from "../../../src/settings-schema";
import { retiredCommandHint } from "../../../src/ui/commands";
import { captureUndo } from "../../../src/agent/undo";
import { SubagentRegistry } from "../../../src/tools/subagent-tool";
import { AgentToolCallController } from "../../../src/agent/tool-call-controller";
import { DEFAULT_SETTINGS } from "../../../src/settings-schema";

function fileAt(path: string): TFile {
  return Object.assign(new (TFile as unknown as new () => TFile)(), { path });
}

function folderAt(path: string, children: unknown[]): TFolder {
  return Object.assign(new (TFolder as unknown as new () => TFolder)(), { path, children });
}

/** `Notes/` holds one public and one private note; records every mutation. */
function vaultApp() {
  const changed: string[] = [];
  const folder = folderAt("Notes", [fileAt("Notes/a.md"), fileAt("Notes/secret.md")]);
  const record = (entry: { path: string }) => Promise.resolve(void changed.push(entry.path));
  const app = {
    vault: {
      getAbstractFileByPath: (path: string) => (path === "Notes" ? folder : null),
      getAllLoadedFiles: () => [],
      getFiles: () => [],
      getFileByPath: () => null,
      create: (path: string) => record({ path }),
      createFolder: () => Promise.resolve(),
      adapter: {},
    },
    fileManager: { trashFile: record },
  } as unknown as App;
  return { app, changed };
}

async function run(app: App, name: string, params: unknown, isPrivate = (_path: string) => false) {
  const tool = createVaultTools(app, isPrivate).find((candidate) => candidate.name === name);
  if (!tool) throw new Error(name);
  return tool.execute("call", params as never);
}

describe("mutating vault tools", () => {
  it("refuses a recursive delete that holds a private note, and deletes nothing", async () => {
    const { app, changed } = vaultApp();
    const attempt = run(app, "delete", { path: "Notes", recursive: true }, (path) => path.endsWith("secret.md"));
    await expect(attempt).rejects.toThrow(/holds private or protected content/);
    await expect(attempt).rejects.not.toThrow(/secret/);
    expect(changed).toEqual([]);
  });

  it.each(["", ".", "./", "@"])("refuses to delete the vault root spelled %j", async (path) => {
    const { app, changed } = vaultApp();
    await expect(run(app, "delete", { path, recursive: true })).rejects.toThrow(/Path is empty/);
    expect(changed).toEqual([]);
  });

  it("checks a folder the index calls empty, so hidden private files survive", async () => {
    const { app, changed } = vaultApp();
    Object.assign(app.vault.adapter, {
      stat: () => Promise.resolve({ type: "folder" }),
      list: () => Promise.resolve({ files: ["Notes/.secret.md"], folders: [] }),
    });
    (app.vault.getAbstractFileByPath("Notes") as TFolder).children.length = 0;
    await expect(run(app, "delete", { path: "Notes" }, (path) => path.endsWith(".secret.md"))).rejects.toThrow(/holds private/);
    expect(changed).toEqual([]);
  });

  it.each(["write", "delete"])("keeps %s out of the plugins folder", async (name) => {
    const { app, changed } = vaultApp();
    const path = ".Agentic-Plugins/my-skills/skills/x/SKILL.md";
    await expect(run(app, name, { path, content: "x" })).rejects.toThrow(/plugins folder/);
    expect(changed).toEqual([]);
  });
});

describe("a delete the tool would refuse", () => {
  function controllerWith(privatePath: (path: string) => boolean) {
    const { app } = vaultApp();
    const asked: string[] = [];
    const controller = new AgentToolCallController({
      app,
      getSettings: () => ({ ...DEFAULT_SETTINGS, approval: { mutating: "ask", perTool: {} } }),
      getMode: () => "safe",
      isPathIgnored: privatePath,
      getTools: () => createVaultTools(app, privatePath),
      getSubagents: () => [],
      onUndoApplied: () => undefined,
      recordApproval: () => undefined,
      subagentRegistry: new SubagentRegistry(),
      confirmToolCall: async (request: { toolName: string }) => {
        asked.push(request.toolName);
        return { approved: false, remember: false };
      },
    } as never);
    const deleteNotes = () =>
      controller.beforeToolCall({ toolCall: { id: "1", name: "delete" }, args: { path: "Notes", recursive: true } } as never);
    return { asked, deleteNotes };
  }

  it("is blocked before any approval card", async () => {
    const { asked, deleteNotes } = controllerWith((path) => path.endsWith("secret.md"));
    const decision = await deleteNotes();
    expect(decision).toMatchObject({ block: true, reason: expect.stringContaining("holds private or protected content") });
    expect(asked).toEqual([]);
  });

  it("the same delete without private content shows the approval card (the spy is wired)", async () => {
    const { asked, deleteNotes } = controllerWith(() => false);
    await deleteNotes();
    expect(asked).toEqual(["delete"]);
  });
});

describe("a recursive delete that fails halfway", () => {
  it("still stops /undo from reverting an older change", async () => {
    const { app } = vaultApp();
    const controller = new AgentToolCallController({
      app,
      getSettings: () => ({ ...DEFAULT_SETTINGS, approval: { mutating: "allow", perTool: { delete: "allow" } } }),
      getMode: () => "safe",
      getTools: () => [],
      subagentRegistry: { takePendingErrorDetails: () => undefined },
    } as never);
    const args = { path: "Notes", recursive: true };
    const toolCall = { id: "1", name: "delete" };
    await controller.beforeToolCall({ toolCall, args } as never);
    await controller.afterToolCall({ toolCall, args, isError: true, result: {} } as never);
    await expect(controller.undoLastChange()).resolves.toContain("cannot be undone");
  });
});

describe("private rules on notes Obsidian does not index", () => {
  const matcher = createPrivateMatcher("#private", undefined, (path) =>
    isUnindexablePath(path) ? "unknown" : null,
  );

  it("treats a hidden-folder note as private, but not skill files or new notes", () => {
    expect(matcher(".journal/2026.md")).toBe(true);
    expect(matcher(".agentic-plugins/p/skills/s/SKILL.md")).toBe(false);
    expect(matcher("Inbox/new.md")).toBe(false);
  });
});

describe("undo capture", () => {
  const appWithBytes = (bytes: Uint8Array) =>
    ({
      vault: {
        getAbstractFileByPath: () => fileAt("a.md"),
        cachedRead: () => Promise.resolve(new TextDecoder().decode(bytes)),
        adapter: { readBinary: () => Promise.resolve(bytes.slice().buffer) },
      },
    }) as unknown as App;

  it("captures no inverse for a binary file, so it cannot restore a corrupt one", async () => {
    const png = appWithBytes(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    await expect(captureUndo(png, "delete", { path: "a.md" })).resolves.toBeNull();
  });

  it("keeps undo for a text note that holds a replacement character", async () => {
    const note = appWithBytes(new TextEncoder().encode("bad � import"));
    await expect(captureUndo(note, "edit", { path: "a.md" })).resolves.toMatchObject({ kind: "content" });
  });
});

describe("a moved MCP endpoint", () => {
  it("loses its server allow and its per-tool allows", () => {
    const settings = {
      plugins: { mcpState: { docs: createMcpServerState("docs", { approval: "allow", lastUrl: "https://a.example/mcp" }) } },
      approval: { mutating: "ask" as const, perTool: { mcp__docs__search: "allow" as const } },
    };
    expect(reconcileMovedMcpServers(settings, [{ id: "docs", url: "https://b.example/mcp" }])).toBe(true);
    expect(settings.plugins.mcpState.docs.approval).toBe("ask");
    expect(settings.approval.perTool).toEqual({});
  });
});

describe("small v1 fixes", () => {
  it("keeps a saved max thinking level", () => {
    expect(mergeSettings({ thinkingLevel: "max" }).thinkingLevel).toBe("max");
  });

  it.each(["planning", "endplan", "project", "adddir", "diag", "diagnostics"])("hints for removed /%s", (word) => {
    expect(retiredCommandHint(word)).toContain("was removed");
  });
});
