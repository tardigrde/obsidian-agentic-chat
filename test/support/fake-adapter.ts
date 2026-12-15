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

  constructor(initialFiles: Record<string, string> = {}) {
    for (const [path, content] of Object.entries(initialFiles)) this.files.set(path, content);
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
    this.files.set(path, data);
    this.touch(path);
  }

  /** Like Obsidian: append creates a missing file. */
  async append(path: string, data: string): Promise<void> {
    await this.applyFault("append", path);
    this.files.set(path, (this.files.get(path) ?? "") + data);
    this.touch(path);
  }

  async read(path: string): Promise<string> {
    await this.applyFault("read", path);
    const content = this.files.get(path);
    if (content === undefined) throw new Error(`Not found: ${path}`);
    return content;
  }

  async exists(path: string): Promise<boolean> {
    return this.files.has(path) || this.folders.has(path);
  }

  /** Like Obsidian: creates missing parents; an existing folder is fine. */
  async mkdir(path: string): Promise<void> {
    const parts = path.split("/");
    for (let index = 1; index <= parts.length; index += 1) this.folders.add(parts.slice(0, index).join("/"));
  }

  /** Like Obsidian: removing a missing file throws. */
  async remove(path: string): Promise<void> {
    if (!this.files.has(path)) throw new Error(`ENOENT: no such file or directory, unlink '${path}'`);
    this.files.delete(path);
    this.mtimes.delete(path);
  }

  /** Obsidian's vault trash: moves a file to `.trash/<file name>`. */
  async trashLocal(path: string): Promise<void> {
    const content = this.files.get(path);
    if (content === undefined) throw new Error(`ENOENT: ${path}`);
    this.files.set(`.trash/${path.slice(path.lastIndexOf("/") + 1)}`, content);
    this.files.delete(path);
  }

  /** Like Obsidian: a missing source or an existing destination throws. */
  async rename(oldPath: string, newPath: string): Promise<void> {
    if (!this.files.has(oldPath) && !this.folders.has(oldPath)) throw new Error(`Not found: ${oldPath}`);
    if (this.folders.has(newPath) || (this.files.has(newPath) && !this.renameOverwrites)) throw new Error(`Destination file already exists: ${newPath}`);
    const content = this.files.get(oldPath);
    if (content !== undefined) {
      this.files.set(newPath, content);
      this.files.delete(oldPath);
      this.mtimes.set(newPath, this.mtimes.get(oldPath) ?? this.clock);
      this.mtimes.delete(oldPath);
      return;
    }
    if (this.folders.has(oldPath)) {
      this.moveFolder(oldPath, newPath);
      return;
    }
    throw new Error(`Not found: ${oldPath}`);
  }

  /** Like Obsidian: direct children only, as full paths. */
  async list(path: string): Promise<{ files: string[]; folders: string[] }> {
    const prefix = path ? `${path}/` : "";
    const direct = (entry: string) => entry.startsWith(prefix) && !entry.slice(prefix.length).includes("/") && entry.length > prefix.length;
    return { files: [...this.files.keys()].filter(direct), folders: [...this.folders].filter(direct) };
  }

  async stat(
    path: string,
  ): Promise<{ type: "file" | "folder"; ctime: number; mtime: number; size: number } | null> {
    const content = this.files.get(path);
    if (content !== undefined) return { type: "file", ctime: 0, mtime: this.mtimes.get(path) ?? 0, size: new TextEncoder().encode(content).length };
    if (this.folders.has(path)) return { type: "folder", ctime: 0, mtime: 0, size: 0 };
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
        const content = this.files.get(file) as string;
        this.files.delete(file);
        const moved = `${newPath}${file.slice(oldPath.length)}`;
        this.files.set(moved, content);
        const mtime = this.mtimes.get(file);
        this.mtimes.delete(file);
        if (mtime !== undefined) this.mtimes.set(moved, mtime);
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
