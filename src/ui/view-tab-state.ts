import { MAX_TABS, type ChatTabs } from "./chat-tabs";

/**
 * The open tabs as Obsidian keeps them in the view state (workspace layout):
 * conversation file paths and the active one. Unknown fields are ignored.
 */
export interface ViewTabState {
  openTabs: string[];
  activeTab: number;
}

/** The stored tabs, cut to `max` unique paths; undefined when the state holds none. */
export function parseViewTabState(state: unknown, max: number): ViewTabState | undefined {
  if (!state || typeof state !== "object") return undefined;
  const { openTabs, activeTab } = state as { openTabs?: unknown; activeTab?: unknown };
  if (!Array.isArray(openTabs)) return undefined;
  const paths = openTabs.filter((path): path is string => typeof path === "string" && path.length > 0);
  if (paths.length === 0) return undefined;
  const active = typeof activeTab === "number" && Number.isInteger(activeTab) ? activeTab : 0;
  const unique = [...new Set(paths)].slice(0, max);
  // The active tab by its path, so a dropped duplicate cannot shift it.
  return { openTabs: unique, activeTab: Math.max(0, unique.indexOf(paths[active] ?? "")) };
}

export interface SavedTabsDeps {
  tabs: () => ChatTabs;
  restore: (state: ViewTabState) => Promise<void>;
  /** Ask Obsidian to write the layout. */
  save: () => void;
}

/** Keeps the view state in step with the open tabs, and restores it once. */
export class SavedTabs {
  /**
   * `unread` until Obsidian handed back the stored state, so a fresh view cannot
   * overwrite it. While the stored tabs load it holds them: the layout keeps them,
   * not the half-built list. Then `live`, for good.
   */
  private phase: "unread" | ViewTabState | "live" = "unread";
  private saved = "";
  private generation = 0;

  constructor(private readonly deps: SavedTabsDeps) {}

  state(): ViewTabState {
    return typeof this.phase === "object" ? this.phase : this.open();
  }

  /** True while the stored tabs load: a send now would reach a tab the restore replaces. */
  isRestoring(): boolean {
    return typeof this.phase === "object";
  }

  /** Clear restore state when the view closes so a reopened leaf can restore cleanly. */
  reset(): void {
    this.generation += 1;
    this.phase = "unread";
    this.saved = "";
  }

  async load(state: unknown): Promise<void> {
    if (this.phase === "live") return;
    const generation = this.generation;
    const stored = parseViewTabState(state, MAX_TABS);
    if (stored) this.phase = stored;
    try {
      if (stored) await this.deps.restore(stored);
    } finally {
      if (this.generation === generation) this.phase = "live";
    }
  }

  changed(): void {
    if (this.phase !== "live") return;
    const next = JSON.stringify(this.open());
    if (next === this.saved) return;
    this.saved = next;
    this.deps.save();
  }

  private open(): ViewTabState {
    const tabs = this.deps.tabs();
    const all = tabs.allTabs();
    // A tab with no message is not kept across a reload (A03-M23).
    const kept = all.filter((tab) => (tab.service.getSessionInfo()?.messageCount ?? 0) > 0);
    const paths = kept.map((tab) => tab.service.getSessionInfo()?.path ?? "");
    const active = all[tabs.activeIndexValue]?.service.getSessionInfo()?.path ?? "";
    const openTabs = paths.filter((path) => path.length > 0);
    return { openTabs, activeTab: Math.max(0, openTabs.indexOf(active)) };
  }
}
