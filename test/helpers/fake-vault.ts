import { TFile, TFolder } from "obsidian";

/** In-memory stand-in for Obsidian's Vault, backing the vault-tool tests. */
export class FakeVault {
  private readonly root = new TFolder();
  private readonly files = new Map<string, { file: TFile; content: string }>();
  private readonly folders = new Map<string, TFolder>();
  private readonly diskOnlyFolders = new Set<string>();
  private readonly diskOnlyFiles = new Map<string, string>();
  private readonly binaryBytes = new Map<string, { bytes: Uint8Array; text: string }>();
  private readonly adapterExistsOverrides = new Map<string, boolean>();
  private readonly rmdirErrors = new Map<string, { code?: string; message?: string }>();
  private readonly config = new Map<string, unknown>();
  private lastMtime = 0;

  constructor() {
    this.root.path = "/";
    this.root.name = "";
    this.folders.set("/", this.root);
  }

  addDiskOnlyFolder(path: string): void {
    if (this.folders.has(path)) throw new Error(`FakeVault: ${path} is indexed; use hideFolderFromTree`);
    this.diskOnlyFolders.add(path);
  }
  addDiskOnlyFile(path: string, content: string): void {
    this.diskOnlyFiles.set(path, content);
  }

  /** Hide a folder from the vault tree while keeping it on "disk" (adapter.exists true). Simulates dot-folder not indexed. */
  hideFolderFromTree(path: string): void {
    const folder = this.folders.get(path);
    if (folder) {
      this.hideFolderBranch(path, folder);
    } else if (!this.diskOnlyFolders.has(path)) {
      this.diskOnlyFolders.add(path);
    }
  }

  private hideFolderBranch(path: string, folder: TFolder): void {
    this.folders.delete(path);
    this.diskOnlyFolders.add(path);
    const parent = folder.parent;
    if (parent) {
      parent.children = parent.children.filter((child) => child.path !== path);
    }
    // Also keep all nested files/folders on disk but hidden from tree
    this.hideNestedFolders(path);
    this.hideNestedFiles(path);
  }

  private hideNestedFolders(path: string): void {
    for (const key of [...this.folders.keys()]) {
      if (!this.isPathOrUnder(key, path)) continue;
      const nested = this.folders.get(key);
      if (!nested) continue;
      this.folders.delete(key);
      this.diskOnlyFolders.add(key);
    }
  }

  private hideNestedFiles(path: string): void {
    for (const key of [...this.files.keys()]) {
      if (!this.isPathOrUnder(key, path)) continue;
      const entry = this.files.get(key);
      if (!entry) continue;
      this.files.delete(key);
      this.diskOnlyFiles.set(key, entry.content);
    }
  }

  private isPathOrUnder(key: string, path: string): boolean {
    return key === path || key.startsWith(`${path}/`);
  }

  /** Force adapter.exists to return a specific value for a path (e.g. simulate IO error via override + throw). */
  setAdapterExistsOverride(path: string, exists: boolean): void {
    this.adapterExistsOverrides.set(path, exists);
  }

  clearAdapterExistsOverride(path: string): void {
    this.adapterExistsOverrides.delete(path);
  }

  /** Make the next rmdir for this exact path throw an error with optional code. */
  setRmdirError(path: string, error: { code?: string; message?: string } | null): void {
    if (error) this.rmdirErrors.set(path, error);
    else this.rmdirErrors.delete(path);
  }

  getRoot(): TFolder {
    return this.root;
  }

  getAbstractFileByPath(path: string): TFile | TFolder | null {
    return this.files.get(path)?.file ?? this.folders.get(path) ?? null;
  }

  getFileByPath(path: string): TFile | null {
    return this.files.get(path)?.file ?? null;
  }

  getMarkdownFiles(): TFile[] {
    return [...this.files.values()]
      .filter((entry) => entry.file.extension === "md")
      .map((entry) => entry.file);
  }

  getFiles(): TFile[] {
    return [...this.files.values()].map((entry) => entry.file);
  }

  getAllLoadedFiles(): Array<TFile | TFolder> {
    return [...this.folders.values(), ...this.getFiles()];
  }

  getConfig(key: string): unknown {
    return this.config.get(key);
  }

  setConfig(key: string, value: unknown): void {
    this.config.set(key, value);
  }

  async cachedRead(file: TFile): Promise<string> {
    const entry = this.files.get(file.path);
    if (!entry) throw new Error(`File not found: ${file.path}`);
    return entry.content;
  }

  async read(file: TFile): Promise<string> {
    const entry = this.files.get(file.path);
    if (!entry) throw new Error(`File not found: ${file.path}`);
    return entry.content;
  }

  async create(path: string, content: string): Promise<TFile> {
    if (this.files.has(path)) throw new Error(`File already exists: ${path}`);
    const file = new TFile();
    file.path = path;
    file.name = path.split("/").pop() ?? path;
    file.extension = extensionOfName(file.name);
    file.basename = basenameOfName(file.name);
    this.touch(file, content);
    await this.ensureFolderChain(this.parentPathOf(path));
    const parent = this.folders.get(this.parentPathOf(path)) ?? this.root;
    file.parent = parent;
    parent.children.push(file);
    this.files.set(path, { file, content });
    return file;
  }

  /** Obsidian `Vault.rename`: moves the file without link prompts/updates. */
  async rename(file: TFile, newPath: string): Promise<void> {
    const entry = this.files.get(file.path);
    if (!entry) throw new Error(`File not found: ${file.path}`);
    if (this.files.has(newPath) || this.folders.has(newPath)) {
      throw new Error(`Destination already exists: ${newPath}`);
    }
    this.renameFileEntries(file.path, newPath);
  }

  async modify(file: TFile, content: string): Promise<void> {
    const entry = this.files.get(file.path);
    if (!entry) throw new Error(`File not found: ${file.path}`);
    this.binaryBytes.delete(file.path); // a text write replaces the bytes, even with the same text
    entry.content = content;
    this.touch(entry.file, entry.content);
  }

  async process(file: TFile, fn: (content: string) => string): Promise<string> {
    const entry = this.files.get(file.path);
    if (!entry) throw new Error(`File not found: ${file.path}`);
    const next = fn(entry.content); // a throwing transform writes nothing, so the bytes stay
    this.binaryBytes.delete(file.path);
    entry.content = next;
    this.touch(entry.file, entry.content);
    return entry.content;
  }

  async append(file: TFile, content: string): Promise<void> {
    const entry = this.files.get(file.path);
    if (!entry) throw new Error(`File not found: ${file.path}`);
    this.binaryBytes.delete(file.path);
    entry.content += content;
    this.touch(entry.file, entry.content);
  }

  /** Like Obsidian: `system: false` moves the file to the vault's `.trash`; the system trash removes it. */
  async trash(file: TFile, system = true): Promise<void> {
    const content = this.files.get(file.path)?.content;
    const kept = this.binaryBytes.get(file.path);
    this.binaryBytes.delete(file.path);
    if (!system && content !== undefined) {
      this.diskOnlyFolders.add(".trash");
      this.diskOnlyFiles.set(`.trash/${file.name}`, content);
      if (kept) this.binaryBytes.set(`.trash/${file.name}`, kept);
    }
    this.files.delete(file.path);
    const siblings = file.parent?.children;
    const index = siblings?.indexOf(file) ?? -1;
    if (siblings && index >= 0) siblings.splice(index, 1);
  }

  /** Obsidian's `vault.createBinary`; the fake stores text, as `adapter.writeBinary` does. */
  async createBinary(path: string, data: ArrayBuffer): Promise<TFile> {
    const bytes = new Uint8Array(data.slice(0));
    const text = new TextDecoder("utf-8").decode(bytes);
    const file = await this.create(path, text);
    this.binaryBytes.set(path, { bytes, text });
    return file;
  }

  async createFolder(path: string): Promise<TFolder> {
    if (this.folders.has(path) || this.files.has(path)) {
      throw new Error(`Folder already exists: ${path}`);
    }
    await this.ensureFolderChain(path);
    const folder = this.folders.get(path) as TFolder;
    return folder;
  }

  contentOf(path: string): string | undefined {
    return this.files.get(path)?.content;
  }

  hasFolder(path: string): boolean {
    return this.folders.has(path);
  }

  /** Adapter-like surface the plugin touches directly (list/read/rename/rmdir). */
  readonly adapter: FakeVaultAdapter = {
    exists: async (path: string): Promise<boolean> => await this.adapterExists(path),
    list: async (path: string): Promise<{ folders: string[]; files: string[] }> => {
      const normalized = path === "/" ? "" : path.replace(/\/+$/, "");
      // Like Obsidian (measured in test/e2e/specs/vault-semantics.e2e.ts): a missing path or a file throws.
      if (normalized && (this.files.has(normalized) || this.diskOnlyFiles.has(normalized))) {
        throw Object.assign(new Error(`ENOTDIR: not a directory, scandir '${path}'`), { code: "ENOTDIR" });
      }
      if (normalized && !(await this.adapterExists(normalized))) {
        throw Object.assign(new Error(`ENOENT: no such file or directory, scandir '${path}'`), { code: "ENOENT" });
      }
      const prefix = normalized ? `${normalized}/` : "";
      const topLevel = (key: string): boolean => (prefix ? key.startsWith(prefix) && !key.slice(prefix.length).includes("/") : !key.includes("/"));
      const folderKeys = new Set<string>([...this.folders.keys(), ...this.diskOnlyFolders]);
      const fileKeys = new Set<string>([...this.files.keys(), ...this.diskOnlyFiles.keys()]);
      return {
        folders: [...folderKeys].filter((key) => key !== "/" && topLevel(key)),
        files: [...fileKeys].filter(topLevel),
      };
    },
    read: async (path: string): Promise<string> => {
      const entry = this.files.get(path);
      if (entry) return entry.content;
      const diskContent = this.diskOnlyFiles.get(path);
      if (diskContent !== undefined) return diskContent;
      throw new Error(`File not found: ${path}`);
    },
    write: async (path: string, content: string): Promise<void> => {
      this.binaryBytes.delete(path);
      const entry = this.files.get(path);
      if (entry) {
        entry.content = String(content);
        return;
      }
      if (this.diskOnlyFiles.has(path)) {
        this.diskOnlyFiles.set(path, String(content));
        return;
      }
      // Like Obsidian's adapter: no folder is created for the file.
      const parent = this.parentPathOf(path);
      if (parent && !(await this.adapterExists(parent))) {
        throw Object.assign(new Error(`ENOENT: no such file or directory, open '${path}'`), { code: "ENOENT" });
      }
      // Obsidian never indexes a dot-folder file.
      if (isHiddenPath(path)) {
        this.diskOnlyFiles.set(path, String(content));
        return;
      }
      await this.create(path, String(content));
    },
    mkdir: async (path: string): Promise<void> => {
      if (isHiddenPath(path)) this.diskOnlyFolders.add(path);
      else await this.ensureFolderChain(path);
    },
    // Bytes are kept as UTF-8 text here, and the file follows the rules of `write`: folder, overwrite, dot-folders.
    writeBinary: async (path: string, data: ArrayBuffer): Promise<void> => {
      const bytes = new Uint8Array(data.slice(0));
      const text = new TextDecoder("utf-8").decode(bytes);
      await this.adapter.write(path, text);
      this.binaryBytes.set(path, { bytes, text });
    },
    // The bytes of a writeBinary file, as long as the text has not changed since; otherwise the text as UTF-8.
    readBinary: async (path: string): Promise<ArrayBuffer> => {
      const text = await this.adapter.read(path);
      const kept = this.binaryBytes.get(path);
      const bytes = kept && kept.text === text ? kept.bytes : new TextEncoder().encode(text);
      return bytes.slice().buffer;
    },
    rename: async (from: string, to: string): Promise<void> => {
      // Like Obsidian: a missing source, an existing destination (file or folder) and a missing parent throw.
      if (!(await this.adapterExists(from))) throw Object.assign(new Error(`ENOENT: no such file or directory, rename '${from}'`), { code: "ENOENT" });
      if (await this.adapterExists(to)) throw new Error("Destination file already exists!");
      const parent = this.parentPathOf(to);
      if (parent && !(await this.adapterExists(parent))) {
        throw Object.assign(new Error(`ENOENT: no such file or directory, rename '${from}' -> '${to}'`), { code: "ENOENT" });
      }
      this.renameFileEntries(from, to);
      this.renameFolderEntries(from, to);
    },
    rmdir: async (path: string, recursive: boolean): Promise<void> => {
      this.throwIfRmdirError(path);
      if (!(await this.adapterExists(path))) throw Object.assign(new Error(`ENOENT: no such file or directory, lstat '${path}'`), { code: "ENOENT" });
      const isFile = this.files.has(path) || this.diskOnlyFiles.has(path);
      // Like Obsidian: a file is removed; a folder needs recursive=true, even an empty one.
      if (!isFile && !recursive) throw new Error(`Path is a directory: rm returned EISDIR (is a directory) ${path}`);
      this.deleteFilesUnder(path);
      this.deleteFoldersUnder(path);
    },
  };

  private async adapterExists(path: string): Promise<boolean> {
    if (this.adapterExistsOverrides.has(path)) return this.adapterExistsOverrides.get(path)!;
    if (this.diskOnlyFolders.has(path)) return true;
    if (this.diskOnlyFiles.has(path)) return true;
    return this.existsUnderDiskOnlyPrefix(path) || this.folders.has(path) || this.files.has(path);
  }

  private existsUnderDiskOnlyPrefix(path: string): boolean {
    // Disk-only prefix: any diskOnly file under this folder counts as exists for folder path
    for (const key of this.diskOnlyFolders) {
      if (key.startsWith(`${path}/`)) return true;
    }
    for (const key of this.diskOnlyFiles.keys()) {
      if (this.isPathOrUnder(key, path)) return true;
    }
    return false;
  }

  private renameFileEntries(from: string, to: string): void {
    const moves: Array<[string, string]> = [];
    for (const key of this.files.keys()) {
      if (this.isPathOrUnder(key, from)) moves.push([key, to + key.slice(from.length)]);
    }
    for (const key of this.diskOnlyFiles.keys()) {
      if (this.isPathOrUnder(key, from)) moves.push([key, to + key.slice(from.length)]);
    }
    for (const [oldPath, newPath] of moves) {
      this.moveFileEntry(oldPath, newPath);
    }
  }

  private moveFileEntry(oldPath: string, newPath: string): void {
    const bytes = this.binaryBytes.get(oldPath);
    this.binaryBytes.delete(oldPath);
    this.binaryBytes.delete(newPath);
    if (bytes) this.binaryBytes.set(newPath, bytes);
    const entry = this.files.get(oldPath);
    if (!entry) {
      this.moveDiskOnlyFileEntry(oldPath, newPath);
      return;
    }
    this.files.delete(oldPath);
    entry.file.path = newPath;
    entry.file.name = newPath.split("/").pop() ?? newPath;
    entry.file.extension = extensionOfName(entry.file.name);
    entry.file.basename = basenameOfName(entry.file.name);
    this.files.set(newPath, entry);
  }

  private moveDiskOnlyFileEntry(oldPath: string, newPath: string): void {
    const content = this.diskOnlyFiles.get(oldPath);
    if (content === undefined) return;
    this.diskOnlyFiles.delete(oldPath);
    this.diskOnlyFiles.set(newPath, content);
  }

  private renameFolderEntries(from: string, to: string): void {
    const folderMoves: Array<[string, string]> = [];
    for (const key of this.folders.keys()) {
      if (key !== "/" && this.isPathOrUnder(key, from)) {
        folderMoves.push([key, to + key.slice(from.length)]);
      }
    }
    for (const key of this.diskOnlyFolders) {
      if (this.isPathOrUnder(key, from)) {
        folderMoves.push([key, to + key.slice(from.length)]);
      }
    }
    // A folder is either indexed or disk-only, never both: a duplicate means
    // the fake's own bookkeeping is broken, so fail loudly instead of hiding it.
    const seen = new Set<string>();
    for (const [oldPath, newPath] of folderMoves) {
      if (seen.has(oldPath)) throw new Error(`FakeVault: folder ${oldPath} is both indexed and disk-only`);
      seen.add(oldPath);
      this.moveFolderEntry(oldPath, newPath);
    }
  }

  private moveFolderEntry(oldPath: string, newPath: string): void {
    const folder = this.folders.get(oldPath);
    if (folder) {
      this.folders.delete(oldPath);
      folder.path = newPath;
      folder.name = newPath.split("/").pop() ?? newPath;
      this.folders.set(newPath, folder);
      return;
    }
    if (this.diskOnlyFolders.has(oldPath)) {
      this.diskOnlyFolders.delete(oldPath);
      this.diskOnlyFolders.add(newPath);
    }
  }

  private throwIfRmdirError(path: string): void {
    const err = this.rmdirErrors.get(path);
    if (!err) return;
    throw Object.assign(new Error(err.message ?? "ENOENT: no such file or directory"), err);
  }

  private shouldSkipRmdir(path: string): boolean {
    if (this.folders.has(path) || this.diskOnlyFolders.has(path)) return false;
    return !this.hasAnyFileUnder(path);
  }

  private hasAnyFileUnder(path: string): boolean {
    return [...this.files.keys(), ...this.diskOnlyFiles.keys()].some((key) => this.isPathOrUnder(key, path));
  }

  private deleteFilesUnder(path: string): void {
    for (const key of [...this.binaryBytes.keys()]) if (this.isPathOrUnder(key, path)) this.binaryBytes.delete(key);
    for (const key of [...this.files.keys()]) {
      if (this.isPathOrUnder(key, path)) this.files.delete(key);
    }
    for (const key of [...this.diskOnlyFiles.keys()]) {
      if (this.isPathOrUnder(key, path)) this.diskOnlyFiles.delete(key);
    }
  }

  private deleteFoldersUnder(path: string): void {
    for (const key of [...this.folders.keys()]) {
      if (key !== "/" && this.isPathOrUnder(key, path)) {
        this.detachFolderFromParent(key);
        this.folders.delete(key);
      }
    }
    for (const key of [...this.diskOnlyFolders]) {
      if (this.isPathOrUnder(key, path)) this.diskOnlyFolders.delete(key);
    }
  }

  private detachFolderFromParent(key: string): void {
    const parent = this.folders.get(key)?.parent;
    if (parent) parent.children = parent.children.filter((child) => child.path !== key);
  }

  /** Recompute parent/children pointers after folder moves (rename/rmdir). */
  refreshTreePointers(): void {
    this.refreshFolderParents();
    this.refreshFolderChildren();
    this.refreshFileParents();
  }

  private refreshFolderParents(): void {
    const sortedFolders = [...this.folders.keys()].sort((a, b) => a.split("/").length - b.split("/").length);
    for (const key of sortedFolders) {
      const folder = this.folders.get(key);
      if (!folder || key === "/") continue;
      const parent = key.includes("/") ? this.folders.get(this.parentPathOf(key)) : this.root;
      folder.parent = parent ?? this.root;
    }
  }

  private refreshFolderChildren(): void {
    for (const folder of this.folders.values()) {
      const parent = folder.parent;
      if (!parent) continue;
      parent.children = [...parent.children].filter((child) => child.path !== folder.path);
      if (folder.path !== parent.path && !parent.children.includes(folder)) parent.children.push(folder);
    }
  }

  private refreshFileParents(): void {
    for (const entry of this.files.values()) {
      const { file } = entry;
      const parent = file.path.includes("/") ? this.folders.get(this.parentPathOf(file.path)) : this.root;
      file.parent = parent ?? this.root;
      if (!parent) continue;
      parent.children = [...parent.children].filter((child) => child.path !== file.path);
      if (!parent.children.includes(file)) parent.children.push(file);
    }
  }

  private async ensureFolderChain(path: string): Promise<void> {
    if (!path) return;
    const segments = path.split("/").filter(Boolean);
    let current = "";
    for (const segment of segments) {
      const next = current ? `${current}/${segment}` : segment;
      if (!this.folders.has(next)) {
        // Creating a folder through the vault indexes it, so it is no longer disk-only.
        this.diskOnlyFolders.delete(next);
        const folder = new TFolder();
        folder.path = next;
        folder.name = segment;
        folder.parent = current ? (this.folders.get(current) ?? this.root) : this.root;
        folder.parent.children.push(folder);
        this.folders.set(next, folder);
      }
      current = next;
    }
  }

  /** Size and a strictly growing mtime, as Obsidian sets them on every write. */
  private touch(file: TFile, content: string): void {
    this.lastMtime = Math.max(Date.now(), this.lastMtime + 1);
    const ctime = file.stat?.ctime ?? this.lastMtime;
    file.stat = { ctime, mtime: this.lastMtime, size: new TextEncoder().encode(content).length };
  }

  private parentPathOf(path: string): string {
    const index = path.lastIndexOf("/");
    return index === -1 ? "" : path.slice(0, index);
  }
}

function isHiddenPath(path: string): boolean {
  return path.split("/").some((segment) => segment.startsWith("."));
}

function extensionOfName(name: string): string {
  return name.includes(".") ? name.split(".").pop() ?? "" : "";
}

function basenameOfName(name: string): string {
  return name.includes(".") ? name.slice(0, name.lastIndexOf(".")) : name;
}

type FakeVaultAdapter = {
  exists(path: string): Promise<boolean>;
  list(path: string): Promise<{ folders: string[]; files: string[] }>;
  read(path: string): Promise<string>;
  write(path: string, content: string): Promise<void>;
  mkdir(path: string): Promise<void>;
  writeBinary(path: string, data: ArrayBuffer): Promise<void>;
  readBinary(path: string): Promise<ArrayBuffer>;
  rename(from: string, to: string): Promise<void>;
  rmdir(path: string, recursive: boolean): Promise<void>;
};

export class FakeApp {
  vault = new FakeVault();
  activeFile: TFile | null = null;
  workspace = {
    getActiveFile: (): TFile | null => this.activeFile,
  };
}