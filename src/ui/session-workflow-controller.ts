import type { SessionInfo } from "../session/session-manager";
import type { SessionListCallbacks } from "./session-list-modal";
import type { WorkflowRenderer } from "./workflow-renderer";
import { errorMessage } from "../utils/errors";

export interface SessionWorkflowControllerOptions {
  listSessions: () => Promise<SessionInfo[]>;
  activeSessionPath: () => string | null;
  clearSessions: () => Promise<number>;
  loadSession: (path: string) => void;
  deleteSession: (path: string) => Promise<void>;
  renameSession: (path: string, name: string) => Promise<void>;
  openList: (sessions: SessionInfo[], activePath: string | null, callbacks: SessionListCallbacks) => void;
  afterClear: () => void;
  renderer: WorkflowRenderer;
}

export class SessionWorkflowController {
  /** One History open at a time: a double-click must not stack two modals (A03-M21). */
  private openingList = false;

  constructor(private readonly options: SessionWorkflowControllerOptions) {}

  async run(arg: string): Promise<void> {
    this.options.renderer.clear();
    const [subcommand, ...rest] = arg.trim().split(/\s+/).filter(Boolean);
    if (!subcommand) {
      await this.openList();
      return;
    }
    if (subcommand !== "clear") {
      this.options.renderer.error('Usage: /sessions [clear --confirm]');
      return;
    }
    if (!rest.includes("--confirm")) {
      this.options.renderer.error("This deletes all conversations in the current session scope. Re-run with /sessions clear --confirm.");
      return;
    }
    const deleted = await this.options.clearSessions();
    // -1 means the clear failed and the caller already reported it. Do not run
    // afterClear (which resets the transcript) or print a success line.
    if (deleted < 0) return;
    this.options.afterClear();
    this.options.renderer.info("Conversations", [["Deleted", `${deleted} conversation${deleted === 1 ? "" : "s"}.`]]);
  }

  private async openList(): Promise<void> {
    if (this.openingList) return;
    this.openingList = true;
    let listed: SessionInfo[];
    try {
      listed = await this.options.listSessions();
    } catch (error) {
      // The history button calls run() without awaiting it, so a rejection
      // here would leave the user with no modal and no message.
      this.options.renderer.error(`Could not list conversations: ${errorMessage(error)}`);
      return;
    } finally {
      this.openingList = false;
    }
    // Empty sessions stay hidden; an unreadable file or one from a newer format
    // is shown so it is not lost without a notice.
    const sessions = listed.filter(
      (session) => session.messageCount > 0 || session.unreadable || session.newerVersion !== undefined,
    );
    this.options.openList(sessions, this.options.activeSessionPath(), {
      load: (session) => this.options.loadSession(session.path),
      delete: (session) => this.options.deleteSession(session.path),
      rename: (session, name) => this.options.renameSession(session.path, name),
    });
  }
}
