import { type App, type Component, Modal, setIcon } from "obsidian";
import { openDialog } from "./open-dialogs";
import { acHook } from "./test-hooks";

/** The "Open full report" button the subagent row and its reported-back block share (#783). */
export function createOpenReportButton(
  parent: HTMLElement,
  artifactId: string,
  title: string,
  onOpenReport: (artifactId: string, title: string) => void,
): HTMLButtonElement {
  const open = acHook(
    parent.createEl("button", { cls: "agentic-chat-subagent-open-report", attr: { type: "button" } }),
    "subagent-open-report",
  );
  const icon = open.createSpan({ cls: "agentic-chat-subagent-open-report-icon", attr: { "aria-hidden": "true" } });
  setIcon(icon, "file-text");
  open.createSpan({ cls: "agentic-chat-subagent-open-report-label", text: "Open full report" });
  open.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    onOpenReport(artifactId, title);
  });
  return open;
}

export function openReportModal(owner: Component | undefined, app: App, title: string, load: () => Promise<string>): void {
  openDialog(owner, new SubagentReportModal(app, title, load));
}

/**
 * "Open full report" (U5 #13): a long subagent report is kept whole as an
 * artifact; the row shows its head, and this modal shows all of it.
 */
class SubagentReportModal extends Modal {
  constructor(
    app: App,
    private readonly title: string,
    private readonly load: () => Promise<string>,
  ) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText(this.title);
    this.modalEl.addClass("agentic-chat-report-modal");
    const body = this.contentEl.createEl("pre", { cls: "agentic-chat-report-modal-body", text: "Loading…" });
    this.load().then(
      (text) => body.setText(text),
      (error: unknown) => body.setText(`Could not open the report: ${error instanceof Error ? error.message : String(error)}`),
    );
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
