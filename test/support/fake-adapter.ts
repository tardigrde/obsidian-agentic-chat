import type { DataAdapter } from "obsidian";
import type { ToolArtifactStoreLike } from "../../src/artifacts/tool-artifact-store";

interface AdapterFault {
  error?: Error;
  gate?: Promise<void>;
}

/**
 * One in-memory DataAdapter for unit tests.
 *
 * Files, folders, rename, stat, and queued per-operation faults live in one
 * place, so a new DataAdapter method is added here instead of in every test.
 */
export class FakeAdapter {
  readonly files = new Map<string, string>();
  readonly folders = new Set<string>();
  /**
   * Desktop Obsidian refuses to rename onto an existing file (measured in
   * test/e2e/specs/vault-semantics.e2e.ts). `DataAdapter` does not promise
   * either way, so a test may opt in to an adapter that overwrites.
   */
  renameOverwrites = false;
  /** mtime per file: stable between writes, like a real file system. */
  private readonly mtimes = new Map<string, number>();
  private clock = 1_000;
  private readonly faults = new Map<string, AdapterFault[]>();
  /** Bytes of a file written with writeBinary; `files` holds its text view. Any text write drops them. */
  protected readonly binary = new Map<string, Uint8Array>();

  constructor(initialFiles: Record<string, string> = {}) {
    // A seeded file sits in real folders: seeding creates the parents, the rules below do not.
    for (const [path, content] of Object.entries(initialFiles)) {
      this.files.set(path, content);
      this.addParents(path);
    }
  }

  /** Put a file in place with its folders, as a test fixture: the write rules do not apply to seeding. */
  seed(path: string, data: string): this {
    this.binary.delete(path);
    this.files.set(path, data);
    this.addParents(path);
    this.touch(path);
    return this;
  }

  /** Like `seed`, for a file with bytes that are not UTF-8 text (a PDF). */
  seedBinary(path: string, bytes: Uint8Array): this {
    this.seed(path, new TextDecoder("utf-8").decode(bytes));
    this.binary.set(path, bytes.slice());
    return this;
  }

  /** Forget a file: its text, its bytes and its time. */
  private dropFile(path: string): void {
    this.files.delete(path);
    this.binary.delete(path);
    this.mtimes.delete(path);
  }

  /** Move a file with its text, its bytes and its time; whatever was at `to` is replaced. */
  private moveFile(from: string, to: string): void {
    const content = this.files.get(from) as string;
    const bytes = this.binary.get(from);
    const mtime = this.mtimes.get(from);
    this.dropFile(from);
    this.dropFile(to);
    this.files.set(to, content);
    if (bytes) this.binary.set(to, bytes);
    this.mtimes.set(to, mtime ?? this.clock);
  }

  private addParents(path: string): void {
    const parts = path.split("/");
    for (let index = 1; index < parts.length; index += 1) this.folders.add(parts.slice(0, index).join("/"));
  }

  private parentOf(path: string): string {
    return path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
  }

  /** A folder exists when it was made, or when something is stored under it. */
  private folderExists(path: string): boolean {
    if (path === "" || this.folders.has(path)) return true;
    const prefix = `${path}/`;
    return [...this.files.keys(), ...this.folders].some((key) => key.startsWith(prefix));
  }

  /** Like Obsidian (measured in test/e2e/specs/vault-semantics.e2e.ts): a write into a missing folder fails. */
  private requireParent(path: string): void {
    const parent = this.parentOf(path);
    if (!this.folderExists(parent)) throw Object.assign(new Error(`ENOENT: no such file or directory, open '${path}'`), { code: "ENOENT" });
  }

  failNextWrite(path: string, error: Error): this {
    return this.enqueue("write", path, { error });
  }

  failNextRead(path: string, error: Error): this {
    return this.enqueue("read", path, { error });
  }

  failNextAppend(path: string, error: Error): this {
    return this.enqueue("append", path, { error });
  }

  delayNextRead(path: string, gate: Promise<void>): this {
    return this.enqueue("read", path, { gate });
  }

  delayNextWrite(path: string, gate: Promise<void>): this {
    return this.enqueue("write", path, { gate });
  }

  delayNextAppend(path: string, gate: Promise<void>): this {
    return this.enqueue("append", path, { gate });
  }

  private enqueue(operation: string, path: string, fault: AdapterFault): this {
    const key = `${operation}:${path}`;
    const queue = this.faults.get(key) ?? [];
    queue.push(fault);
    this.faults.set(key, queue);
    return this;
  }

  private async applyFault(operation: string, path: string): Promise<void> {
    const queue = this.faults.get(`${operation}:${path}`);
    if (!queue || queue.length === 0) return;
    const fault = queue.shift() as AdapterFault;
    if (fault.gate) await fault.gate;
    if (fault.error) throw fault.error;
  }

  private touch(path: string): void {
    this.clock += 1;
    this.mtimes.set(path, this.clock);
  }

  async write(path: string, data: string): Promise<void> {
    await this.applyFault("write", path);
    this.requireParent(path);
    this.binary.delete(path);
    this.files.set(path, data);
    this.touch(path);
  }

  /** Like Obsidian: append creates a missing file, but not its folder. */
  async append(path: string, data: string): Promise<void> {
    await this.applyFault("append", path);
    this.requireParent(path);
    const kept = this.binary.get(path);
    if (kept) {
      // Append adds bytes; the bytes already there stay as they are.
      const added = new TextEncoder().encode(data);
      const joined = new Uint8Array(kept.length + added.length);
      joined.set(kept);
      joined.set(added, kept.length);
      this.binary.set(path, joined);
      this.files.set(path, new TextDecoder("utf-8").decode(joined));
    } else {
      this.files.set(path, (this.files.get(path) ?? "") + data);
    }
    this.touch(path);
  }

  /** Like Obsidian: the bytes round-trip; a missing parent folder or a missing file throws. */
  async writeBinary(path: string, data: ArrayBuffer): Promise<void> {
    this.requireParent(path);
    const bytes = new Uint8Array(data.slice(0));
    this.binary.set(path, bytes);
    this.files.set(path, new TextDecoder("utf-8").decode(bytes));
    this.touch(path);
  }

  async readBinary(path: string): Promise<ArrayBuffer> {
    const bytes = this.binary.get(path) ?? (this.files.has(path) ? new TextEncoder().encode(this.files.get(path)) : undefined);
    if (!bytes) throw new Error(`ENOENT: no such file or directory, open '${path}'`);
    return bytes.slice().buffer;
  }

  async read(path: string): Promise<string> {
    await this.applyFault("read", path);
    const content = this.files.get(path);
    if (content === undefined) throw new Error(`Not found: ${path}`);
    return content;
  }

  async exists(path: string): Promise<boolean> {
    return this.files.has(path) || this.folderExists(path);
  }

  /** Like Obsidian: creates missing parents; an existing folder is fine. */
  async mkdir(path: string): Promise<void> {
    const parts = path.split("/");
    for (let index = 1; index <= parts.length; index += 1) this.folders.add(parts.slice(0, index).join("/"));
  }

  /** Like Obsidian: removing a missing file throws. */
  async remove(path: string): Promise<void> {
    if (!this.files.has(path)) throw new Error(`ENOENT: no such file or directory, unlink '${path}'`);
    this.dropFile(path);
  }

  /** Obsidian's vault trash: moves a file or a folder to `.trash/<name>`; a missing path throws. */
  async trashLocal(path: string): Promise<void> {
    const name = path.slice(path.lastIndexOf("/") + 1);
    const content = this.files.get(path);
    if (content !== undefined) {
      this.folders.add(".trash");
      this.moveFile(path, `.trash/${name}`);
      return;
    }
    if (!this.folderExists(path)) throw new Error(`ENOENT: no such file or directory, rename '${path}'`);
    this.folders.add(".trash");
    this.moveFolder(path, `.trash/${name}`);
    this.folders.add(`.trash/${name}`);
    for (const folder of [...this.folders]) if (folder === path || folder.startsWith(`${path}/`)) this.folders.delete(folder);
  }

  /** Like Obsidian: a file is removed; a folder needs recursive=true, even an empty one; a missing path throws. */
  async rmdir(path: string, recursive: boolean): Promise<void> {
    if (this.files.has(path)) {
      this.dropFile(path);
      return;
    }
    if (!this.folderExists(path)) throw new Error(`ENOENT: no such file or directory, lstat '${path}'`);
    if (!recursive) throw new Error(`Path is a directory: rm returned EISDIR (is a directory) ${path}`);
    const under = (key: string) => key === path || key.startsWith(`${path}/`);
    for (const key of [...this.files.keys()].filter(under)) this.dropFile(key);
    for (const key of [...this.folders].filter(under)) this.folders.delete(key);
  }

  /** Like Obsidian: a missing source, an existing destination or a missing parent folder throws. */
  async rename(oldPath: string, newPath: string): Promise<void> {
    if (!this.files.has(oldPath) && !this.folderExists(oldPath)) throw new Error(`Not found: ${oldPath}`);
    if (!this.files.has(oldPath) && this.files.has(newPath)) throw new Error(`Destination file already exists: ${newPath}`); // a folder never replaces a file
    if (this.folderExists(newPath) || (this.files.has(newPath) && !this.renameOverwrites)) throw new Error(`Destination file already exists: ${newPath}`);
    if (!this.folderExists(this.parentOf(newPath))) throw Object.assign(new Error(`ENOENT: no such file or directory, rename '${oldPath}' -> '${newPath}'`), { code: "ENOENT" });
    if (this.files.has(oldPath)) {
      this.moveFile(oldPath, newPath);
      return;
    }
    if (this.folderExists(oldPath)) {
      this.folders.add(oldPath); // an implied folder becomes a real one before it moves
      this.moveFolder(oldPath, newPath);
      return;
    }
    throw new Error(`Not found: ${oldPath}`);
  }

  /** Like Obsidian: direct children only, as full paths; a missing path or a file throws. */
  async list(path: string): Promise<{ files: string[]; folders: string[] }> {
    const bare = path.replace(/\/+$/, "");
    if (this.files.has(bare)) throw new Error(`ENOTDIR: not a directory, scandir '${path}'`);
    if (!this.folderExists(bare)) throw new Error(`ENOENT: no such file or directory, scandir '${path}'`);
    const prefix = bare ? `${bare}/` : "";
    const direct = (entry: string) => entry.startsWith(prefix) && !entry.slice(prefix.length).includes("/") && entry.length > prefix.length;
    // A folder is also implied by a file or a folder further down.
    const implied = new Set<string>();
    for (const key of [...this.files.keys(), ...this.folders]) {
      if (!key.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      if (rest.includes("/")) implied.add(`${prefix}${rest.slice(0, rest.indexOf("/"))}`);
    }
    return { files: [...this.files.keys()].filter(direct), folders: [...new Set([...[...this.folders].filter(direct), ...implied])] };
  }

  async stat(
    path: string,
  ): Promise<{ type: "file" | "folder"; ctime: number; mtime: number; size: number } | null> {
    const content = this.files.get(path);
    if (content !== undefined) return { type: "file", ctime: 0, mtime: this.mtimes.get(path) ?? 0, size: this.binary.get(path)?.length ?? new TextEncoder().encode(content).length };
    if (this.folderExists(path)) return { type: "folder", ctime: 0, mtime: 0, size: 0 };
    return null;
  }

  asDataAdapter(): DataAdapter {
    return this as unknown as DataAdapter;
  }

  private moveFolder(oldPath: string, newPath: string): void {
    for (const folder of [...this.folders]) {
      if (folder === oldPath || folder.startsWith(`${oldPath}/`)) {
        this.folders.delete(folder);
        this.folders.add(`${newPath}${folder.slice(oldPath.length)}`);
      }
    }
    for (const file of [...this.files.keys()]) {
      if (file.startsWith(`${oldPath}/`)) {
        this.moveFile(file, `${newPath}${file.slice(oldPath.length)}`);
      }
    }
  }
}

/** A DataAdapter over a fixed file map, for loaders that only read. */
export function fakeAdapter(files: Record<string, string> = {}): DataAdapter {
  return new FakeAdapter(files).asDataAdapter();
}

export const noopArtifactStore: ToolArtifactStoreLike = {
  async writeArtifact(input) {
    return {
      id: "artifact-1",
      label: input.label,
      sourceToolName: input.sourceToolName,
      contentType: input.contentType ?? "text/plain",
      createdAt: "2026-06-24T00:00:00.000Z",
      charLength: input.text.length,
    };
  },
  async readArtifact() {
    return {
      metadata: {
        id: "artifact-1",
        label: "Artifact",
        sourceToolName: "tool",
        contentType: "text/plain",
        createdAt: "2026-06-24T00:00:00.000Z",
        charLength: 0,
      },
      text: "",
    };
  },
};
