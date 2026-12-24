import { App, Modal, Scope, setIcon } from "obsidian";
import type { SessionInfo } from "../session/session-manager";
import { confirmWithModal } from "./confirm-modal";
import {
  applySessionRename,
  emptySessionMessage,
  removeSessionByPath,
  resolveSessionRename,
  restoreSessionAt,
  sessionRenameDraft,
  sessionRows,
} from "./session-list-state";
import { showErrorNotice } from "./notifications";

export { filterSessions } from "./session-list-state";

export interface SessionListCallbacks {
  load: (session: SessionInfo) => void;
  delete: (session: SessionInfo) => Promise<void>;
  rename: (session: SessionInfo, name: string) => Promise<void>;
}

/** How long after the last keystroke the search re-filters the list. */
const SEARCH_DEBOUNCE_MS = 150;

/** Browse, resume, or delete past conversations. */
export class SessionListModal extends Modal {
  private sessions: SessionInfo[];
  private query = "";
  private listEl: HTMLElement | null = null;
  private searchTimer: number | null = null;
  /** Gives Escape and the pointer back when the rename field goes away; safe to call twice. */
  private releaseRename: (() => void) | null = null;

  constructor(
    app: App,
    sessions: SessionInfo[],
    private readonly activePath: string | null,
    private readonly callbacks: SessionListCallbacks,
  ) {
    super(app);
    // Own a mutable copy so sequential deletes shrink the list instead of
    // re-filtering a stale snapshot (which made deleted rows reappear).
    this.sessions = [...sessions];
  }

  onOpen(): void {
    const { contentEl, titleEl } = this;
    titleEl.setText("Conversations");
    contentEl.addClass("agentic-chat-session-list");

    // Only offer search once there's enough to scroll through.
    if (this.sessions.length > 1) {
      const search = contentEl.createEl("input", {
        cls: "agentic-chat-session-search",
        attr: { type: "search", placeholder: "Search conversations…" },
      });
      search.focus();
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
    if (this.searchTimer !== null) window.clearTimeout(this.searchTimer);
    this.releaseRename?.();
    this.contentEl.empty();
  }

  private renderList(): void {
    const list = this.listEl;
    if (!list) return;
    this.releaseRename?.();
    list.empty();
    if (!list.dataset.acArrows) {
      // Up and Down move focus between the loadable rows.
      list.dataset.acArrows = "1";
      list.addEventListener("keydown", (event) => moveRowFocus(list, event));
    }
    const rows = sessionRows(this.sessions, this.query, this.activePath);
    if (rows.length === 0) {
      list.createEl("p", { cls: "agentic-chat-session-empty", text: emptySessionMessage(this.sessions.length) });
      return;
    }
    for (const rowState of rows) {
      const { session } = rowState;
      const row = list.createDiv({ cls: "agentic-chat-session-row" });
      if (rowState.active) row.addClass("is-active");

      const main = row.createDiv({ cls: "agentic-chat-session-main" });
      const titleEl = main.createDiv({ cls: "agentic-chat-session-title", text: rowState.title });
      main.createDiv({ cls: "agentic-chat-session-meta", text: rowState.meta });
      // An unreadable file or one from a newer format can only be deleted: it
      // cannot load here, and a rename appends to a file this build cannot read.
      if (session.unreadable || session.newerVersion !== undefined) {
        row.addClass("is-unreadable");
      } else {
        const load = (): void => {
          this.callbacks.load(session);
          this.close();
        };
        main.addEventListener("click", load);
        // Keyboard users (chaos A2): the row is a button; Enter or Space loads it.
        main.setAttribute("role", "button");
        main.tabIndex = 0;
        main.addEventListener("keydown", (event) => {
          // Only keys aimed at the row: the rename input inside it bubbles here too.
          if (event.target !== main || (event.key !== "Enter" && event.key !== " ")) return;
          event.preventDefault();
          load();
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
    }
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

  /** True while a delete confirm is open: a second tap must not stack another one. */
  private confirmingDelete = false;

  private async confirmDelete(session: SessionInfo, title: string): Promise<void> {
    if (this.confirmingDelete) return;
    this.confirmingDelete = true;
    let confirmed: boolean;
    try {
      confirmed = await confirmWithModal(this.app, {
        title: "Delete conversation?",
        message: `"${title}" moves to the vault trash. If the trash fails, it is deleted for good.`,
        confirmText: "Delete",
        destructive: true,
      });
    } finally {
      this.confirmingDelete = false;
    }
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

  /** Swap a session's title for an inline text input; commit on Enter/blur. */
  private beginRename(session: SessionInfo, titleEl: HTMLElement): void {
    // A rename is already in progress on this row — don't stack inputs/listeners.
    if (titleEl.querySelector(".agentic-chat-session-rename-input")) return;
    const current = sessionRenameDraft(session);
    const input = titleEl.createEl("input", {
      cls: "agentic-chat-session-rename-input",
      attr: { type: "text", value: current },
    });
    titleEl.firstChild?.remove();
    // The rename commits on an explicit act: Enter or Escape, focus moving to
    // another element, or a click elsewhere in the modal. A blur that moves
    // focus nowhere (switching apps, a frame settling) does not (#426 item 9).
    let committed = false;
    const clickAway = (event: PointerEvent): void => {
      if (event.target !== input) void commit(true);
    };
    const commit = async (save: boolean): Promise<void> => {
      if (committed) return;
      committed = true;
      release();
      const next = resolveSessionRename(session, input.value, save);
      if (next !== null) {
        try {
          await this.callbacks.rename(session, next);
          // Only update the in-memory name once the rename actually persisted.
          Object.assign(session, applySessionRename(session, next));
        } catch (error) {
          console.error("Agentic chat: failed to rename session", error);
          showErrorNotice("Failed to rename conversation.");
        }
      }
      this.renderList();
    };
    input.addEventListener("click", (event) => event.stopPropagation());
    input.addEventListener("keydown", (event) => {
      event.stopPropagation();
      // An IME uses Enter/Escape to confirm or cancel its candidate; the rename must wait.
      if (event.isComposing) return;
      if (event.key === "Enter") {
        event.preventDefault();
        void commit(true);
      } else if (event.key === "Escape") {
        event.preventDefault();
        void commit(false);
      }
    });
    input.addEventListener("focusout", (event) => {
      if (event.relatedTarget) void commit(true);
    });
    // Obsidian gives a key to the top scope before the page sees it, and the
    // modal's scope closes the window on Escape. While the field is open, its
    // own scope is on top; every other key still goes to the modal's scope.
    const scope = new Scope(this.scope);
    scope.register([], "Escape", (event) => {
      if (event.isComposing) return;
      void commit(false);
      return false;
    });
    const release = (): void => {
      this.modalEl.removeEventListener("pointerdown", clickAway, true);
      this.app.keymap?.popScope(scope);
    };
    this.releaseRename = release;
    this.modalEl.addEventListener("pointerdown", clickAway, true);
    this.app.keymap?.pushScope(scope);
    input.focus();
    input.select();
  }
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
