import { describe, expect, it } from "vitest";
import { disallowedToolPath, getParentPath, normalizeFolderPath, normalizedPathArgs, normalizeVaultPath } from "../../../src/vault/path";

describe("normalizeVaultPath", () => {
  it("keeps a clean vault-relative path", () => {
    expect(normalizeVaultPath("Folder/Note.md")).toBe("Folder/Note.md");
  });

  it("strips a leading @ reference and backslashes", () => {
    expect(normalizeVaultPath("@/Folder/Note.md")).toBe("Folder/Note.md");
    expect(normalizeVaultPath("Folder\\Note.md")).toBe("Folder/Note.md");
  });

  it("rejects absolute paths", () => {
    expect(() => normalizeVaultPath("/etc/passwd")).toThrow(/vault-relative/);
  });

  it("rejects Windows drive and network paths as absolute", () => {
    for (const path of ["C:\\Users\\me\\notes.md", "c:/notes.md", "D:", "\\\\server\\share\\x.md"]) {
      expect(() => normalizeVaultPath(path), path).toThrow(/vault-relative/);
    }
    expect(normalizeVaultPath("C-notes.md")).toBe("C-notes.md");
  });

  it("rejects parent-directory escapes", () => {
    expect(() => normalizeVaultPath("../secrets.md")).toThrow(/'\.\.'/);
    expect(() => normalizeVaultPath("Folder/../../escape.md")).toThrow(/'\.\.'/);
  });

  it("blocks the plugin's own internals by default", () => {
    expect(() => normalizeVaultPath(".obsidian/plugins/agentic-chat/data.json")).toThrow(/plugin internals/);
  });

  it("allows plugin internals when explicitly opted in", () => {
    expect(normalizeVaultPath(".obsidian/plugins/agentic-chat/sessions/a.jsonl", { allowPluginInternals: true })).toBe(
      ".obsidian/plugins/agentic-chat/sessions/a.jsonl",
    );
  });
});

describe("normalizeFolderPath", () => {
  it("maps the current directory to the empty root", () => {
    expect(normalizeFolderPath(".")).toBe("");
    expect(normalizeFolderPath("")).toBe("");
  });
});

describe("getParentPath", () => {
  it("returns the parent folder, or empty at the root", () => {
    expect(getParentPath("a/b/c.md")).toBe("a/b");
    expect(getParentPath("c.md")).toBe("");
  });
});

describe("disallowedToolPath with prototype names", () => {
  // The result, or "threw": a crash in the tool gate is the bug, not a test error.
  const check = (name: string, args: unknown) => {
    try {
      return disallowedToolPath(name, args);
    } catch {
      return "threw";
    }
  };

  it("treats a tool named like an Object prototype key as a tool without a path", () => {
    expect(check("constructor", { path: "" })).toBeNull();
    expect(check("toString", {})).toBeNull();
    expect(check("__proto__", {})).toBeNull();
  });
});

describe("disallowedToolPath for read, vault_inspect and import_document", () => {
  it("refuses a path outside the vault before any approval card (A05-M21)", () => {
    expect(disallowedToolPath("read", { path: "../outside.md" })).toMatch(/not contain/);
    expect(disallowedToolPath("import_document", { path: "/abs/doc.pdf" })).toMatch(/vault-relative/);
    expect(disallowedToolPath("vault_inspect", { action: "search", path: "../outside" })).toMatch(/not contain/);
  });

  it("accepts a vault_inspect action that names no path", () => {
    expect(disallowedToolPath("vault_inspect", { action: "active_note" })).toBeNull();
    expect(disallowedToolPath("vault_inspect", { action: "search", path: "Notes" })).toBeNull();
  });

  it("accepts the root spellings vault_inspect list supports", () => {
    expect(disallowedToolPath("vault_inspect", { action: "list", path: "/" })).toBeNull();
    expect(disallowedToolPath("vault_inspect", { action: "list", path: "." })).toBeNull();
  });
});

describe("normalizedPathArgs", () => {
  it("returns path then newPath, normalized", () => {
    expect(normalizedPathArgs({ path: "@/A/b.md", newPath: "C\\d.md" })).toEqual(["A/b.md", "C/d.md"]);
  });

  it("leaves out values that are missing, blank, not strings, or refused", () => {
    expect(normalizedPathArgs({ path: "  ", newPath: 3 })).toEqual([]);
    expect(normalizedPathArgs({ path: "../x.md", newPath: "ok.md" })).toEqual(["ok.md"]);
    expect(normalizedPathArgs({ path: "/abs.md" })).toEqual([]);
    expect(normalizedPathArgs(undefined)).toEqual([]);
    expect(normalizedPathArgs("path")).toEqual([]);
  });
});

describe("plugin internals on a case-insensitive disk", () => {
  it("refuses case variants of the plugin's own folder", () => {
    for (const spelling of ["Plugins/agentic-chat/data.json", "PLUGINS/AGENTIC-CHAT/x.md", ".obsidian/plugins/Agentic-Chat/x.md"]) {
      expect(() => normalizeVaultPath(spelling), spelling).toThrow(/internals/);
    }
  });
});
