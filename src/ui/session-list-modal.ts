import { type App, Modal } from "obsidian";
import { flushSync, mount, unmount } from "svelte";
import type { SessionInfo } from "../session/session-manager";
import SessionList from "./session-list.svelte";

export { filterSessions } from "./session-list-state";

export interface SessionListCallbacks {
  load: (session: SessionInfo) => void;
  delete: (session: SessionInfo) => Promise<void>;
  rename: (session: SessionInfo, name: string) => Promise<void>;
}

/** Browse, resume, or delete past conversations. The content is `session-list.svelte`. */
export class SessionListModal extends Modal {
  private list: ReturnType<typeof mount> | null = null;

  constructor(
    app: App,
    private sessions: SessionInfo[],
    private readonly activePath: string | null,
    private readonly callbacks: SessionListCallbacks,
  ) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText("Conversations");
    this.contentEl.addClass("agentic-chat-session-list");
    this.list = mount(SessionList, {
      target: this.contentEl,
      props: {
        modal: this,
        sessions: this.sessions,
        // Keep the current list, for when this window opens again.
        changed: (sessions: SessionInfo[]) => {
          this.sessions = sessions;
        },
        activePath: this.activePath,
        load: (session: SessionInfo) => {
          this.callbacks.load(session);
          this.close();
        },
        deleteSession: (session: SessionInfo) => this.callbacks.delete(session),
        renameSession: (session: SessionInfo, name: string) => this.callbacks.rename(session, name),
      },
    });
    // Put the focus in the search field before Obsidian shows the window.
    flushSync();
  }

  onClose(): void {
    if (this.list) void unmount(this.list);
    this.list = null;
    this.contentEl.empty();
  }
}
