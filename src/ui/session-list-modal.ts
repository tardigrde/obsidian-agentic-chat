import { App, Modal, Platform, Scope, setIcon } from "obsidian";
import type { SessionInfo } from "../session/session-manager";
import { confirmWithModal } from "./confirm-modal";
import { showErrorNotice } from "./notifications";
import {
  applySessionRename,
  emptySessionMessage,
  removeSessionByPath,
  resolveSessionRename,
  restoreSessionAt,
  sessionRenameDraft,
  sessionRows,
  sessionTitle,
  type SessionRowState,
} from "./session-list-state";

export { filterSessions } from "./session-list-state";

export interface SessionListCallbacks {
  load: (session: SessionInfo) => void;
  delete: (session: SessionInfo) => Promise<void>;
  rename: (session: SessionInfo, name: string) => Promise<void>;
}

/** How long after the last keystroke the search re-filters the list. */
const SEARCH_DEBOUNCE_MS = 150;

interface RowRecord {
  row: HTMLElement;
  main: HTMLElement;
  titleEl: HTMLElement;
  metaEl: HTMLElement;
}

/** Browse, resume, or delete past conversations. */
export class SessionListModal extends Modal {
  private sessions: SessionInfo[];
  private query = "";
  private listEl: HTMLElement | null = null;
  private searchTimer: number | null = null;
  private readonly rowRecords = new Map<string, RowRecord>();
  /** Active rename cleanup callbacks keyed by session path; each is idempotent and safe to call twice. */
  private readonly activeRenames = new Map<string, () => void>();
  /** Count of in-flight rename saves per session path so re-entering rename cannot read a stale title. */
  private readonly inFlightRenameCounts = new Map<string, number>();
  /** True when a filtered rename finished while another row was still renaming and needs re-filtering once idle. */
  private filterDirty = false;
  /** Monotonic counter incremented on every open and close to invalidate stale pending open/delete actions. */
  private openGeneration = 0;
  /** The row to open once the in-flight rename settles: the last one clicked. A new rename or delete drops it. */
  private queuedOpen: SessionInfo | null = null;
  /** True while a delete confirm is open: a second tap must not stack another one. */
  private confirmingDelete = false;
  /** In-flight rename write, if any, so click-away Delete/Open waits for it to settle. */
  private pendingRename: Promise<void> | null = null;

  constructor(
    app: App,
    sessions: SessionInfo[],
    private readonly activePath: string | null,
    private readonly callbacks: SessionListCallbacks,
  ) {
    super(app);
    // Own a mutable copy so sequential deletes shrink the list instead of
    // mutating the caller's array or re-filtering a stale snapshot on reopen.
    this.sessions = [...sessions];
  }

  onOpen(): void {
    const { contentEl, titleEl } = this;
    this.openGeneration += 1;
    this.queuedOpen = null;
    this.filterDirty = false;
    this.query = "";
    titleEl.setText("Conversations");
    contentEl.addClass("agentic-chat-session-list");

    // Only offer search once there's enough to scroll through; a delete does not take it away.
    if (this.sessions.length > 1) {
      const search = contentEl.createEl("input", {
        cls: "agentic-chat-session-search",
        attr: { type: "search", placeholder: "Search conversations…" },
      });
      // A phone opens its keyboard for a focused field, and it covers the list.
      if (!Platform.isMobile) search.focus();
      search.addEventListener("input", () => {
        this.query = search.value;
        // Debounce so each keystroke doesn't rebuild the whole list.
        if (this.searchTimer !== null) window.clearTimeout(this.searchTimer);
        this.searchTimer = window.setTimeout(() => {
          this.searchTimer = null;
          this.renderList();
        }, SEARCH_DEBOUNCE_MS);
      });
    }

    this.listEl = contentEl.createDiv({ cls: "agentic-chat-session-rows" });
    this.renderList();
  }

  onClose(): void {
    this.openGeneration += 1;
    this.queuedOpen = null;
    this.filterDirty = false;
    if (this.searchTimer !== null) {
      window.clearTimeout(this.searchTimer);
      this.searchTimer = null;
    }
    this.releaseAllRenames();
    this.rowRecords.clear();
    this.listEl = null;
    this.contentEl.empty();
  }

  private releaseAllRenames(): void {
    for (const release of [...this.activeRenames.values()]) release();
    this.activeRenames.clear();
  }

  private renderList(): void {
    const list = this.listEl;
    if (!list) return;
    if (!list.dataset.acArrows) {
      // Up and Down move focus between the loadable rows.
      list.dataset.acArrows = "1";
      list.addEventListener("keydown", (event) => moveRowFocus(list, event));
    }
    const rows = sessionRows(this.sessions, this.query, this.activePath);
    if (rows.length === 0) {
      this.releaseAllRenames();
      this.rowRecords.clear();
      list.empty();
      list.createEl("p", { cls: "agentic-chat-session-empty", text: emptySessionMessage(this.sessions.length) });
      return;
    }
    list.querySelector(".agentic-chat-session-empty")?.remove();
    this.dropRowsExcept(new Set(rows.map((rowState) => rowState.session.path)));
    for (const [index, rowState] of rows.entries()) {
      const { row } = this.updatedRow(rowState) ?? this.createRow(list, rowState);
      if (list.children[index] !== row) list.insertBefore(row, list.children[index] ?? null);
    }
  }

  private dropRowsExcept(keep: ReadonlySet<string>): void {
    for (const [path, record] of [...this.rowRecords.entries()]) {
      if (keep.has(path)) continue;
      this.activeRenames.get(path)?.();
      record.row.remove();
      this.rowRecords.delete(path);
    }
  }

  /** The row that already shows this session, brought up to date; an open rename field in it stays. */
  private updatedRow(rowState: SessionRowState): RowRecord | undefined {
    const existing = this.rowRecords.get(rowState.session.path);
    if (!existing) return undefined;
    existing.row.toggleClass("is-active", rowState.active);
    existing.metaEl.setText(rowState.meta);
    if (!existing.titleEl.querySelector(".agentic-chat-session-rename-input")) existing.titleEl.setText(rowState.title);
    return existing;
  }

  private createRow(list: HTMLElement, rowState: SessionRowState): RowRecord {
    const { session } = rowState;
    // An unreadable file or one from a newer format can only be deleted: it
    // cannot load here, and a rename appends to a file this build cannot read.
    const loadable = !session.unreadable && session.newerVersion === undefined;
    const row = list.createDiv({ cls: "agentic-chat-session-row" });
    if (rowState.active) row.addClass("is-active");
    if (!loadable) row.addClass("is-unreadable");

    const main = row.createDiv({ cls: "agentic-chat-session-main" });
    const titleEl = main.createDiv({ cls: "agentic-chat-session-title", text: rowState.title });
    const metaEl = main.createDiv({ cls: "agentic-chat-session-meta", text: rowState.meta });

    if (loadable) {
      const open = (): void => this.openSession(session);
      main.addEventListener("click", open);
      // Keyboard users (chaos A2): the row is a button; Enter or Space loads it.
      main.setAttribute("role", "button");
      main.tabIndex = 0;
      main.addEventListener("keydown", (event) => {
        // Only keys aimed at the row: the rename input inside it bubbles here too.
        if (event.target !== main || (event.key !== "Enter" && event.key !== " ")) return;
        event.preventDefault();
        open();
      });
      this.addRenameButton(row, session, titleEl);
    }

    const remove = row.createEl("button", {
      cls: "agentic-chat-session-delete clickable-icon",
      attr: { type: "button", "aria-label": "Delete" },
    });
    setIcon(remove, "trash-2");
    remove.addEventListener("click", (event) => {
      event.stopPropagation();
      void this.confirmDelete(session, rowState.title);
    });
    const record: RowRecord = { row, main, titleEl, metaEl };
    this.rowRecords.set(session.path, record);
    return record;
  }

  private addRenameButton(row: HTMLElement, session: SessionInfo, titleEl: HTMLElement): void {
    const rename = row.createEl("button", {
      cls: "agentic-chat-session-rename clickable-icon",
      attr: { type: "button", "aria-label": "Rename" },
    });
    setIcon(rename, "pencil");
    rename.addEventListener("mousedown", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    rename.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.beginRename(session, titleEl);
    });
  }

  private openSession(session: SessionInfo): void {
    if (this.confirmingDelete) return;
    if (!this.pendingRename) {
      this.loadAndClose(session);
      return;
    }
    this.queuedOpen = session;
    void this.pendingRename.then(() => {
      if (this.queuedOpen === session) this.loadAndClose(session);
    });
  }

  private loadAndClose(session: SessionInfo): void {
    this.callbacks.load(this.sessions.find((entry) => entry.path === session.path) ?? session);
    this.close();
  }

  private async confirmDelete(session: SessionInfo, fallbackTitle: string): Promise<void> {
    if (this.confirmingDelete) return;
    const generation = this.openGeneration;
    this.queuedOpen = null;
    this.confirmingDelete = true;
    let confirmed: boolean;
    try {
      if (this.pendingRename) await this.pendingRename;
      if (this.openGeneration !== generation) return;
      const current = this.sessions.find((entry) => entry.path === session.path);
      if (!current) return;
      const title = current.unreadable || current.newerVersion !== undefined ? fallbackTitle : sessionTitle(current);
      confirmed = await confirmWithModal(this.app, {
        title: "Delete conversation?",
        message: `"${title}" moves to the vault trash. If the trash fails, it is deleted for good.`,
        confirmText: "Delete",
        destructive: true,
      });
    } finally {
      this.confirmingDelete = false;
    }
    if (this.openGeneration !== generation) return;
    const index = this.sessions.findIndex((entry) => entry.path === session.path);
    if (!confirmed || index < 0) return;
    // Optimistically drop the row first: keeps the list responsive.
    this.sessions = removeSessionByPath(this.sessions, session.path);
    this.renderList();
    await this.deleteSession(session, index);
  }

  private async deleteSession(session: SessionInfo, index: number): Promise<void> {
    try {
      await this.callbacks.delete(session);
    } catch (error) {
      console.error("Agentic chat: failed to delete session", error);
      // The optimistic removal was wrong — the session still exists. Put the
      // row back so the list matches reality and tell the user it failed.
      this.sessions = restoreSessionAt(this.sessions, session, index);
      this.renderList();
      showErrorNotice("Failed to delete conversation.");
    }
  }

  private persistRename(session: SessionInfo, name: string): Promise<void> {
    const path = session.path;
    this.inFlightRenameCounts.set(path, (this.inFlightRenameCounts.get(path) ?? 0) + 1);
    const previous = this.pendingRename;
    const run = (async () => {
      if (previous) await previous;
      try {
        await this.callbacks.rename(session, name);
        // Only update the in-memory name once the rename actually persisted.
        const updated = applySessionRename(session, name);
        Object.assign(session, updated);
        this.sessions = this.sessions.map((entry) => (entry.path === path ? Object.assign(entry, updated) : entry));
        this.syncRowTitle(session);
      } catch (error) {
        console.error("Agentic chat: failed to rename session", error);
        this.syncRowTitle(session);
        showErrorNotice("Failed to rename conversation.");
      }
    })().finally(() => {
      const remaining = (this.inFlightRenameCounts.get(path) ?? 1) - 1;
      if (remaining <= 0) this.inFlightRenameCounts.delete(path);
      else this.inFlightRenameCounts.set(path, remaining);
      if (this.pendingRename === run) this.pendingRename = null;
    });
    this.pendingRename = run;
    return run;
  }

  /** Update one row's title in place so a finishing rename never disturbs another active rename field. */
  private syncRowTitle(session: SessionInfo): void {
    if (!this.listEl) return;
    if (this.query.trim()) {
      if (this.activeRenames.size === 0) {
        this.filterDirty = false;
        this.renderList();
        return;
      }
      this.filterDirty = true;
    }
    const titleEl = this.rowRecords.get(session.path)?.titleEl;
    if (!titleEl || titleEl.querySelector(".agentic-chat-session-rename-input")) return;
    titleEl.setText(sessionTitle(session));
  }

  /** Swap a session's title for an inline text input; commit on Enter, Escape, focus move, or click-away. */
  private beginRename(session: SessionInfo, titleEl: HTMLElement): void {
    // Do not open a second rename while this row already has an input or an in-flight rename save.
    if (titleEl.querySelector(".agentic-chat-session-rename-input")) return;
    if (this.inFlightRenameCounts.has(session.path)) return;
    this.queuedOpen = null;
    const current = sessionRenameDraft(session);
    titleEl.empty();
    const input = titleEl.createEl("input", {
      cls: "agentic-chat-session-rename-input",
      attr: { type: "text", value: current },
    });

    // The rename commits on an explicit act: Enter or Escape, focus moving to
    // another element, or a click elsewhere in the modal. A blur that moves
    // focus nowhere (switching apps, a frame settling) does not (#426 item 9).
    let committed = false;
    let released = false;
    const scope = new Scope(this.scope);

    const clickAway = (event: PointerEvent): void => {
      if (event.target === input) return;
      const target = event.target as (Node & Partial<Element>) | null;
      const rowEl = input.closest(".agentic-chat-session-row");
      const clickedRowDelete =
        target !== null &&
        typeof target.closest === "function" &&
        rowEl?.contains(target) === true &&
        target.closest(".agentic-chat-session-delete") !== null;
      void commit(!clickedRowDelete);
    };

    const release = (): void => {
      if (released) return;
      released = true;
      this.activeRenames.delete(session.path);
      this.modalEl.removeEventListener("pointerdown", clickAway, true);
      this.app.keymap?.popScope(scope);
    };

    const commit = async (save: boolean): Promise<void> => {
      if (committed) return;
      committed = true;
      release();
      const next = resolveSessionRename(session, input.value, save);
      // Set this row's title at once, without re-rendering other rows; a failed save puts the old one back.
      titleEl.setText(sessionTitle(next === null ? session : applySessionRename(session, next)));
      if (next !== null) await this.persistRename(session, next);
      if (this.filterDirty && this.activeRenames.size === 0 && this.listEl) {
        this.filterDirty = false;
        this.renderList();
      }
    };

    input.addEventListener("click", (event) => event.stopPropagation());
    input.addEventListener("keydown", (event) => {
      event.stopPropagation();
      // An IME uses Enter/Escape to confirm or cancel its candidate; the rename must wait.
      if (isImeEvent(event)) return;
      if (event.key !== "Enter" && event.key !== "Escape") return;
      event.preventDefault();
      void commit(event.key === "Enter");
    });
    input.addEventListener("focusout", (event) => {
      if (event.relatedTarget) void commit(true);
    });
    // Obsidian gives a key to the top scope before the page sees it, and the
    // modal's scope closes the window on Escape. While the field is open, its
    // own scope is on top; every other key still goes to the modal's scope.
    scope.register([], "Escape", (event) => {
      if (!isImeEvent(event)) void commit(false);
      return false;
    });

    this.activeRenames.set(session.path, release);
    this.modalEl.addEventListener("pointerdown", clickAway, true);
    this.app.keymap?.pushScope(scope);
    input.focus();
    input.select();
  }
}

function isImeEvent(event: KeyboardEvent): boolean {
  // WebKit/Safari IME boundary keydowns report keyCode 229 with isComposing false.
  return event.isComposing || Reflect.get(event, "keyCode") === 229;
}

function moveRowFocus(list: HTMLElement, event: KeyboardEvent): void {
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  const rows = Array.from(list.querySelectorAll<HTMLElement>(".agentic-chat-session-main[role='button']"));
  const index = rows.indexOf(event.target as HTMLElement);
  if (index === -1) return;
  const next = rows[index + (event.key === "ArrowDown" ? 1 : -1)];
  if (!next) return;
  event.preventDefault();
  next.focus();
}
