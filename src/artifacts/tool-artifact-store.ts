import { Platform, type App, type DataAdapter, type Plugin } from "obsidian";
import { normalizeFolderPath, pluginArtifactDir } from "../vault/path";
import { ensureAdapterFolder, writeFileAtomically } from "../vault/storage";

export interface ToolArtifactMetadata {
  id: string;
  label: string;
  sourceToolName: string;
  contentType: string;
  createdAt: string;
  charLength: number;
  byteLength?: number;
  dedupKey?: string;
  sourceUrl?: string;
  sourceKind?: string;
  sourceTextHash?: string;
  pinned?: boolean;
}

export interface ToolArtifactWriteInput {
  label: string;
  sourceToolName: string;
  text: string;
  contentType?: string;
  dedupKey?: string;
  sourceUrl?: string;
  sourceKind?: string;
  sourceTextHash?: string;
  pinned?: boolean;
}

export interface ToolArtifactReadResult {
  metadata: ToolArtifactMetadata;
  text: string;
}

export interface ToolArtifactStoreLike {
  writeArtifact(input: ToolArtifactWriteInput): Promise<ToolArtifactMetadata>;
  readArtifact(id: string): Promise<ToolArtifactReadResult>;
  /** The vault-relative path of an artifact's text file, or undefined for an invalid id (#783). */
  artifactPath?(id: string): string | undefined;
  listArtifacts?(): Promise<ToolArtifactMetadata[]>;
  deleteArtifact?(id: string): Promise<boolean>;
  clearArtifacts?(): Promise<number>;
  cleanupArtifacts?(): Promise<void>;
  /** Prune through the in-memory index without rescanning every metadata file. */
  pruneArtifacts?(): Promise<void>;
  pinArtifact?(id: string, pinned?: boolean): Promise<ToolArtifactMetadata>;
  findArtifactByDedupKey?(dedupKey: string): Promise<ToolArtifactReadResult | null>;
  findArtifactBySourceTextHash?(sourceTextHash: string): Promise<ToolArtifactReadResult | null>;
}

export interface ToolArtifactStoreOptions {
  maxArtifactAgeMs?: number;
  maxArtifactCount?: number;
  maxTotalArtifactBytes?: number;
  referencedArtifactIds?: () => Iterable<string> | Promise<Iterable<string>>;
  now?: () => number;
}

const DEFAULT_MAX_ARTIFACT_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_ARTIFACT_COUNT = 200;


export const DEFAULT_DESKTOP_MAX_TOTAL_ARTIFACT_BYTES = 250 * 1024 * 1024;
export const DEFAULT_MOBILE_MAX_TOTAL_ARTIFACT_BYTES = 100 * 1024 * 1024;

export class ToolArtifactStore implements ToolArtifactStoreLike {
  // A write lands `.txt` before `.json`. Peer stores over one folder prune by
  // scanning that folder, so an id whose write is still in flight must survive
  // another instance's orphan sweep (A08-M11).
  private static readonly inFlight = new Map<string, Set<string>>();
  private readonly adapter: DataAdapter;
  private readonly artifactDir: string;
  private readonly maxArtifactAgeMs: number;
  private readonly maxArtifactCount: number;
  private readonly maxTotalArtifactBytes: number;
  private readonly referencedArtifactIds?: () => Iterable<string> | Promise<Iterable<string>>;
  private readonly now: () => number;
  private index: Map<string, ToolArtifactMetadata> | null = null;

  private static inFlightSet(dir: string): Set<string> {
    let set = ToolArtifactStore.inFlight.get(dir);
    if (!set) {
      set = new Set();
      ToolArtifactStore.inFlight.set(dir, set);
    }
    return set;
  }

  constructor(adapter: DataAdapter, artifactDir: string, options: ToolArtifactStoreOptions = {}) {
    this.adapter = adapter;
    this.artifactDir = normalizeFolderPath(artifactDir, { allowPluginInternals: true });
    this.maxArtifactAgeMs = options.maxArtifactAgeMs ?? DEFAULT_MAX_ARTIFACT_AGE_MS;
    this.maxArtifactCount = options.maxArtifactCount ?? DEFAULT_MAX_ARTIFACT_COUNT;
    this.maxTotalArtifactBytes = normalizeByteLimit(options.maxTotalArtifactBytes ?? defaultMaxTotalArtifactBytes());
    this.referencedArtifactIds = options.referencedArtifactIds;
    this.now = options.now ?? Date.now;
  }

  static forPlugin(app: App, plugin: Plugin, options: ToolArtifactStoreOptions = {}): ToolArtifactStore {
    return new ToolArtifactStore(app.vault.adapter, pluginArtifactDir(app, plugin), options);
  }

  /** The vault-relative path of an artifact's text file, or undefined for an invalid id (#783). */
  artifactPath(id: string): string | undefined {
    try {
      return this.artifactFilePath(normalizeArtifactId(id));
    } catch {
      return undefined;
    }
  }

  async writeArtifact(input: ToolArtifactWriteInput): Promise<ToolArtifactMetadata> {
    await ensureAdapterFolder(this.adapter, this.artifactDir);
    const metadata: ToolArtifactMetadata = {
      id: createArtifactId(),
      label: input.label,
      sourceToolName: input.sourceToolName,
      contentType: input.contentType ?? "text/plain",
      createdAt: new Date(this.now()).toISOString(),
      charLength: input.text.length,
      byteLength: utf8ByteLength(input.text),
      dedupKey: input.dedupKey,
      sourceUrl: input.sourceUrl,
      sourceKind: input.sourceKind,
      sourceTextHash: input.sourceTextHash,
      pinned: input.pinned === true,
    };
    const inFlight = ToolArtifactStore.inFlightSet(this.artifactDir);
    inFlight.add(metadata.id);
    try {
      await this.adapter.write(this.artifactFilePath(metadata.id), input.text);
      await this.adapter.write(this.metadataPath(metadata.id), JSON.stringify(metadata, null, 2));
      (await this.ensureIndex()).set(metadata.id, metadata);
      await this.pruneArtifacts();
      return metadata;
    } finally {
      inFlight.delete(metadata.id);
    }
  }

  async readArtifact(id: string): Promise<ToolArtifactReadResult> {
    const safeId = normalizeArtifactId(id);
    const [metadataText, text] = await Promise.all([
      this.adapter.read(this.metadataPath(safeId)),
      this.adapter.read(this.artifactFilePath(safeId)),
    ]);
    return { metadata: parseMetadata(metadataText, safeId, text.length, utf8ByteLength(text)), text };
  }

  async findArtifactByDedupKey(dedupKey: string): Promise<ToolArtifactReadResult | null> {
    const key = dedupKey.trim();
    return key ? this.findNewestReadableArtifact((artifact) => artifact.dedupKey === key) : null;
  }

  async findArtifactBySourceTextHash(sourceTextHash: string): Promise<ToolArtifactReadResult | null> {
    const hash = sourceTextHash.trim();
    return hash ? this.findNewestReadableArtifact((artifact) => artifact.sourceTextHash === hash) : null;
  }

  async listArtifacts(): Promise<ToolArtifactMetadata[]> {
    return this.readAllMetadata();
  }

  async deleteArtifact(id: string): Promise<boolean> {
    const safeId = normalizeArtifactId(id);
    const existed = (await this.adapter.exists(this.artifactFilePath(safeId))) || (await this.adapter.exists(this.metadataPath(safeId)));
    if (existed) await this.removeArtifactFiles(safeId);
    this.index?.delete(safeId);
    return existed;
  }

  async clearArtifacts(): Promise<number> {
    const artifacts = await this.readAllMetadata();
    const ids = new Set(artifacts.map((artifact) => artifact.id));
    for (const id of ids) await this.removeArtifactFiles(id);
    this.index?.clear();
    if (await this.adapter.exists(this.artifactDir)) {
      const listing = await this.adapter.list(this.artifactDir);
      await this.removeOrphanArtifactFiles(listing.files, new Set());
    }
    return ids.size;
  }

  async pinArtifact(id: string, pinned = true): Promise<ToolArtifactMetadata> {
    const safeId = normalizeArtifactId(id);
    const stat = await this.adapter.stat(this.artifactFilePath(safeId));
    const metadata = parseMetadata(await this.adapter.read(this.metadataPath(safeId)), safeId, 0, stat?.size ?? 0);
    const next = { ...metadata, pinned };
    // A rewrite of existing metadata: a torn write would orphan the artifact.
    await writeFileAtomically(this.adapter, this.metadataPath(safeId), JSON.stringify(next, null, 2));
    this.index?.set(safeId, next);
    return next;
  }

  async cleanupArtifacts(): Promise<void> {
    await this.pruneArtifacts();
  }

  async pruneArtifacts(): Promise<void> {
    if (!(await this.adapter.exists(this.artifactDir))) {
      this.index = new Map();
      return;
    }
    const listing = await this.adapter.list(this.artifactDir);
    const metadataFiles = listing.files.filter((path) => path.endsWith(".json"));
    const index = await this.ensureIndex();
    const idOf = (path: string): string => path.split("/").pop()?.replace(/\.json$/, "") ?? "";
    const presentIds = new Set(metadataFiles.map(idOf));
    for (const id of [...index.keys()]) {
      if (!presentIds.has(id)) index.delete(id);
    }
    // Each chat tab has its own store over the same folder. Index what another
    // instance wrote, or the orphan sweep below would delete its files.
    const unindexed = metadataFiles.filter((path) => !index.has(idOf(path)));
    for (const artifact of await Promise.all(unindexed.map((path) => this.readMetadataFile(path)))) {
      if (artifact) index.set(artifact.id, artifact);
    }
    const validArtifacts = [...index.values()];
    const now = this.now();
    const referenced = await this.currentReferencedArtifactIds();
    const inFlight = ToolArtifactStore.inFlightSet(this.artifactDir);
    const byNewest = [...validArtifacts].sort((left, right) => timestampOf(right.createdAt) - timestampOf(left.createdAt));
    const keep = new Set<string>();
    for (const artifact of byNewest) {
      if (artifact.pinned || referenced.has(artifact.id)) keep.add(artifact.id);
    }
    let keptUnpinned = 0;
    for (const artifact of byNewest) {
      if (artifact.pinned || referenced.has(artifact.id)) continue;
      const ageMs = now - timestampOf(artifact.createdAt);
      if (ageMs <= this.maxArtifactAgeMs && keptUnpinned < this.maxArtifactCount) {
        keep.add(artifact.id);
        keptUnpinned += 1;
      }
    }
    enforceTotalByteLimit(keep, byNewest, this.maxTotalArtifactBytes, referenced);
    const knownIds = new Set(validArtifacts.map((artifact) => artifact.id));
    for (const artifact of validArtifacts) {
      if (!keep.has(artifact.id) && !inFlight.has(artifact.id)) {
        await this.removeArtifactFiles(artifact.id);
        index.delete(artifact.id);
      }
    }
    await this.removeOrphanArtifactFiles(listing.files, knownIds);
  }

  private artifactFilePath(id: string): string {
    return `${this.artifactDir}/${id}.txt`;
  }

  private metadataPath(id: string): string {
    return `${this.artifactDir}/${id}.json`;
  }

  private async readMetadataFile(path: string): Promise<ToolArtifactMetadata | null> {
    try {
      const id = path.split("/").pop()?.replace(/\.json$/, "") ?? "";
      const text = await this.adapter.read(path);
      const stat = await this.adapter.stat(this.artifactFilePath(id));
      return parseMetadata(text, id, 0, stat?.size ?? 0);
    } catch {
      return null;
    }
  }

  private async removeArtifactFiles(id: string): Promise<void> {
    await Promise.all([this.removeIfExists(this.artifactFilePath(id)), this.removeIfExists(this.metadataPath(id))]);
  }

  private async removeOrphanArtifactFiles(files: readonly string[], knownIds: Set<string>): Promise<void> {
    const inFlight = ToolArtifactStore.inFlightSet(this.artifactDir);
    for (const path of files) {
      const match = /\/([^/]+)\.(txt|json)$/.exec(path);
      if (match && !knownIds.has(match[1]) && !inFlight.has(match[1])) await this.removeIfExists(path);
    }
  }

  private async removeIfExists(path: string): Promise<void> {
    if (!(await this.adapter.exists(path))) return;
    try {
      await this.adapter.remove(path);
    } catch (error) {
      // A peer store's prune can remove the same file between the check and
      // the remove (A08-M12). Rethrow only when the file is still there.
      if (await this.adapter.exists(path)) throw error;
    }
  }

  private async findNewestReadableArtifact(
    predicate: (artifact: ToolArtifactMetadata) => boolean,
  ): Promise<ToolArtifactReadResult | null> {
    const artifacts = await this.readAllMetadata();
    const matches = artifacts
      .filter(predicate)
      .sort((left, right) => timestampOf(right.createdAt) - timestampOf(left.createdAt));
    for (const match of matches) {
      try {
        return await this.readArtifact(match.id);
      } catch {
        // A stored metadata file whose text is gone is a cache miss, not a
        // permanent dedupe failure: let the caller write a fresh artifact.
      }
    }
    return null;
  }

  private async currentReferencedArtifactIds(): Promise<Set<string>> {
    if (!this.referencedArtifactIds) return new Set();
    const ids = await this.referencedArtifactIds();
    return new Set([...ids].filter((id) => /^[A-Za-z0-9_-]+$/.test(id)));
  }

  private async readAllMetadata(): Promise<ToolArtifactMetadata[]> {
    const index = await this.refreshIndex();
    return [...index.values()].sort((left, right) => timestampOf(right.createdAt) - timestampOf(left.createdAt));
  }

  /** Merge peer stores' files into this store's index (A08-M24). */
  private async refreshIndex(): Promise<Map<string, ToolArtifactMetadata>> {
    const index = await this.ensureIndex();
    if (!(await this.adapter.exists(this.artifactDir))) {
      index.clear();
      return index;
    }
    const listing = await this.adapter.list(this.artifactDir);
    const metadataFiles = listing.files.filter((path) => path.endsWith(".json"));
    const idOf = (path: string): string => path.split("/").pop()?.replace(/\.json$/, "") ?? "";
    const present = new Set(metadataFiles.map(idOf));
    for (const id of [...index.keys()]) if (!present.has(id)) index.delete(id);
    const missing = metadataFiles.filter((path) => !index.has(idOf(path)));
    for (const artifact of await Promise.all(missing.map((path) => this.readMetadataFile(path)))) {
      if (artifact) index.set(artifact.id, artifact);
    }
    return index;
  }

  private async ensureIndex(): Promise<Map<string, ToolArtifactMetadata>> {
    if (this.index) return this.index;
    const index = new Map<string, ToolArtifactMetadata>();
    if (await this.adapter.exists(this.artifactDir)) {
      const listing = await this.adapter.list(this.artifactDir);
      const artifacts = await Promise.all(
        listing.files.filter((path) => path.endsWith(".json")).map((path) => this.readMetadataFile(path)),
      );
      for (const artifact of artifacts) {
        if (artifact) index.set(artifact.id, artifact);
      }
    }
    this.index = index;
    return index;
  }
}

function createArtifactId(): string {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const random = crypto.randomUUID().slice(0, 8);
  return `tool-${timestamp}-${random}`;
}

function normalizeArtifactId(id: string): string {
  const trimmed = id.trim();
  if (!/^[A-Za-z0-9_-]+$/.test(trimmed)) throw new Error("Artifact id must contain only letters, numbers, '_' or '-'.");
  return trimmed;
}

function parseMetadata(
  text: string,
  id: string,
  fallbackCharLength: number,
  fallbackByteLength: number,
): ToolArtifactMetadata {
  const parsed = JSON.parse(text) as Partial<ToolArtifactMetadata>;
  return {
    id: typeof parsed.id === "string" ? parsed.id : id,
    label: typeof parsed.label === "string" ? parsed.label : id,
    sourceToolName: typeof parsed.sourceToolName === "string" ? parsed.sourceToolName : "unknown",
    contentType: typeof parsed.contentType === "string" ? parsed.contentType : "text/plain",
    createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : "",
    charLength: typeof parsed.charLength === "number" ? parsed.charLength : fallbackCharLength,
    byteLength: nonNegativeNumber(parsed.byteLength) ?? fallbackByteLength,
    dedupKey: typeof parsed.dedupKey === "string" ? parsed.dedupKey : undefined,
    sourceUrl: typeof parsed.sourceUrl === "string" ? parsed.sourceUrl : undefined,
    sourceKind: typeof parsed.sourceKind === "string" ? parsed.sourceKind : undefined,
    sourceTextHash: typeof parsed.sourceTextHash === "string" ? parsed.sourceTextHash : undefined,
    pinned: parsed.pinned === true,
  };
}

function timestampOf(value: string): number {
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : 0;
}

function enforceTotalByteLimit(
  keep: Set<string>,
  artifactsByNewest: readonly ToolArtifactMetadata[],
  maxTotalArtifactBytes: number,
  referenced: ReadonlySet<string>,
): void {
  let totalBytes = 0;
  for (const artifact of artifactsByNewest) {
    if (keep.has(artifact.id)) totalBytes += artifactStorageBytes(artifact);
  }
  for (const artifact of [...artifactsByNewest].reverse()) {
    if (totalBytes <= maxTotalArtifactBytes) return;
    if (artifact.pinned || referenced.has(artifact.id) || !keep.has(artifact.id)) continue;
    keep.delete(artifact.id);
    totalBytes -= artifactStorageBytes(artifact);
  }
}

function artifactStorageBytes(artifact: ToolArtifactMetadata): number {
  return artifact.byteLength ?? artifact.charLength;
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function defaultMaxTotalArtifactBytes(): number {
  const platform = Platform as { isMobile?: boolean };
  return platform.isMobile ? DEFAULT_MOBILE_MAX_TOTAL_ARTIFACT_BYTES : DEFAULT_DESKTOP_MAX_TOTAL_ARTIFACT_BYTES;
}

function normalizeByteLimit(value: number): number {
  if (!Number.isFinite(value)) return Number.POSITIVE_INFINITY;
  return Math.max(0, Math.trunc(value));
}

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}
