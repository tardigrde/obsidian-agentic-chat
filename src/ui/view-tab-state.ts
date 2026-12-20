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
  /** False until Obsidian handed back the stored state, so a fresh view cannot overwrite it. */
  private loaded = false;
  /** The stored tabs while they load: the layout keeps them, not the half-built list. */
  private restoring: ViewTabState | undefined;
  private saved = "";

  constructor(private readonly deps: SavedTabsDeps) {}

  state(): ViewTabState {
    return this.restoring ?? this.open();
  }

  /** True while the stored tabs load: a send now would reach a tab the restore replaces. */
  isRestoring(): boolean {
    return this.restoring !== undefined;
  }

  async load(state: unknown): Promise<void> {
    const stored = this.loaded ? undefined : parseViewTabState(state, MAX_TABS);
    this.restoring = stored;
    try {
      if (stored) await this.deps.restore(stored);
    } finally {
      this.restoring = undefined;
      this.loaded = true;
    }
  }

  changed(): void {
    if (!this.loaded) return;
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
