import { describe, expect, it } from "vitest";
import { TFile, TFolder, type App } from "obsidian";
import { createVaultTools } from "../../../src/tools/vault-tools";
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

  it("OWN-4: renaming a folder says folders are not supported", async () => {
    const { app, changed } = vaultApp();
    await expect(run(app, "rename", { path: "Notes", newPath: "Other" })).rejects.toThrow(/Folders are not supported/);
    expect(changed).toEqual([]);
  });

  it("OWN-4: a folder with a trailing slash is still named as a folder, not as a missing file", async () => {
    const { app, changed } = vaultApp();
    await expect(run(app, "rename", { path: "Notes/", newPath: "Other" })).rejects.toThrow(/Folders are not supported/);
    expect(changed).toEqual([]);
  });

  it("SON-3: a folder cycle in adapter.list does not loop forever", async () => {
    const { app } = vaultApp();
    Object.assign(app.vault.adapter, {
      stat: () => Promise.resolve({ type: "folder" }),
      list: () => Promise.resolve({ files: [], folders: ["Notes/sub", "Notes"] }),
    });
    await expect(run(app, "delete", { path: "Notes", recursive: true })).resolves.toBeDefined();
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
      getSettings: () => ({ ...DEFAULT_SETTINGS, approval: { perTool: {} } }),
      getMode: () => "safe",
      isPathIgnored: privatePath,
      getTools: () => createVaultTools(app, privatePath),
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
      getSettings: () => ({ ...DEFAULT_SETTINGS, approval: { perTool: { delete: "allow" } } }),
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
