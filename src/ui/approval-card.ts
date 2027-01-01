import { setIcon, TFile, type App } from "obsidian";
import type { ToolApprovalRequest } from "../agent/agent-service";
import { chatGrantCovers } from "../agent/approval-policy";
import { STOPPED_APPROVAL_REASON, type UserApprovalChoice } from "../agent/tool-call-controller";
import { INTERRUPTED_APPROVAL_REASON } from "../agent/approval-outcomes";
import { buildEditPreview, buildExactEditPreviewWindow, type EditPreview } from "../agent/edit-preview";
import { approvalPreviewNeedsContent, toolApprovalDescription } from "../tools/tool-contracts";
import { inspectDeleteScope, type DeleteScope } from "../vault/delete-guard";
import { countsText } from "../codemode/change-list";
import { compactDiffLines, diffLines, diffPrefix, diffStat, diffTooLarge, sectionAbove, type CompactDiffWindow, type DiffLine } from "../vault/diff";
import { disallowedToolPath, normalizeVaultPath } from "../vault/path";
import { findVaultEntry } from "../vault/path-lookup";
import { allowText, renderScriptChanges } from "./script-changes-card";
import { grantedToolNames, previewArgs, renderAutoNote, renderScriptApproval } from "./approval-card-parts";
import { acHook } from "./test-hooks";
import { isVaultFolder } from "./vault-open";

/** Cap diff lines rendered in the card so a huge change cannot bloat the transcript. */
export const MAX_DIFF_DISPLAY_LINES = 400;
const DEFAULT_DIFF_CONTEXT_LINES = 5;
/** A diff longer than MAX_DIFF_DISPLAY_LINES pages its window by this many lines per "Show more" (A02-M13). */
const CAPPED_DIFF_PAGE_LINES = 100;

/**
 * Lifecycle of one inline approval. `settled` is terminal: the promise has
 * resolved and no later click, key, abort, or tab close can change the choice.
 *
 *   open ──Deny / Esc──▶ deny-armed      (Esc in the reason: back to open)
 *   open | deny-armed ──choice, Stop, abort, close──▶ settled
 */
export type ApprovalCardPhase = "open" | "deny-armed" | "settled";

/** What the resolved card says, in one muted line. */
export type ApprovalOutcome = "allowed" | "always" | "denied" | "stopped" | "interrupted";

export interface ApprovalCardOptions {
  app: App;
  request: ToolApprovalRequest;
  signal?: AbortSignal;
  /** Phase or outcome changed (the view syncs the tab dot and the activity line). */
  onChange?: (card: ApprovalCard) => void;
}

/**
 * The approval for one tool call, rendered in the transcript below the turn's
 * activity line: title, a one-line description, the diff, and Allow /
 * Allow in this chat / Deny. Enter allows; Esc starts the two-step deny. The element
 * outlives a tab switch: the view moves it back in when the tab shows again.
 */
export class ApprovalCard {
  readonly el: HTMLElement;
  readonly choice: Promise<UserApprovalChoice>;
  private phaseValue: ApprovalCardPhase = "open";
  private outcomeValue: ApprovalOutcome | null = null;
  private resolveChoice!: (choice: UserApprovalChoice) => void;
  private readonly request: ToolApprovalRequest;
  private readonly app: App;
  private readonly signal?: AbortSignal;
  private readonly onAbort: () => void;
  private headIcon!: HTMLElement;
  private titleEl!: HTMLElement;
  private descEl: HTMLElement | null = null;
  private bodyEl!: HTMLElement;
  private actionsEl!: HTMLElement;
  private denyButton!: HTMLButtonElement;
  private reasonWrap!: HTMLElement;
  private reasonInput!: HTMLTextAreaElement;
  /** A path the tool refuses: the call can only be denied, so no allow is saved for it. */
  private blocked = false;

  constructor(private readonly options: ApprovalCardOptions) {
    this.request = options.request;
    this.app = options.app;
    this.signal = options.signal;
    this.choice = new Promise((resolve) => (this.resolveChoice = resolve));
    this.el = acHook(createDiv({ cls: "agentic-chat-approval", attr: { tabindex: "-1", role: "group" } }), "approval");
    this.el.setAttribute("data-ac-state", "open");
    this.render();
    this.onAbort = () => this.stop();
    if (this.signal?.aborted) this.stop();
    else this.signal?.addEventListener("abort", this.onAbort, { once: true });
  }

  get phase(): ApprovalCardPhase {
    return this.phaseValue;
  }

  get outcome(): ApprovalOutcome | null {
    return this.outcomeValue;
  }

  /** The gated tool call, when the request names it. */
  get toolCallId(): string | undefined {
    return this.request.toolCallId;
  }

  get settled(): boolean {
    return this.phaseValue === "settled";
  }

  /**
   * Take focus so Enter and Esc work, unless the user is typing in the
   * composer or is inside another approval card (parallel tools can ask at
   * once: an Enter meant for card A must never allow card B).
   */
  focus(composerHasText: boolean): void {
    if (this.settled || composerHasText) return;
    const active = this.el.ownerDocument.activeElement;
    const otherCard = active?.closest?.('[data-ac="approval"]');
    if (otherCard && otherCard !== this.el) return;
    this.el.focus({ preventScroll: true });
  }

  /** Stop, abort, or a closing tab: settle as stopped. */
  stop(): void {
    this.finish({ approved: false, remember: false, reason: STOPPED_APPROVAL_REASON, stopped: true }, "stopped");
  }

  /** A reload or app close: settle as interrupted, not as a user Stop. */
  interrupt(): void {
    this.finish({ approved: false, remember: false, reason: INTERRUPTED_APPROVAL_REASON, stopped: true }, "interrupted");
  }

  private render(): void {
    const head = this.el.createDiv({ cls: "agentic-chat-approval-head" });
    this.headIcon = head.createSpan({ cls: ["agentic-chat-status-icon", "is-needs-you"], attr: { "aria-hidden": "true" } });
    setIcon(this.headIcon, "hand");
    this.titleEl = head.createSpan({ cls: "agentic-chat-approval-title", text: this.request.script?.summary ?? this.request.changes?.summary ?? this.request.label });
    this.bodyEl = this.el.createDiv({ cls: "agentic-chat-approval-body" });
    if (this.request.script) this.descEl = renderScriptApproval(this.bodyEl, this.request.script);
    else if (this.request.changes) {
      this.descEl = renderScriptChanges(this.bodyEl, this.app, this.request.changes, (container, diff) => this.renderDiff(container, diff.before, diff.after, diff.edits));
    } else {
      this.descEl = this.bodyEl.createDiv({ cls: "agentic-chat-approval-desc", text: toolApprovalDescription(this.request.toolName) });
      if (this.request.autoCause) renderAutoNote(this.bodyEl, this.request.autoCause);
      const preview = this.bodyEl.createDiv({ cls: "agentic-chat-approval-preview" });
      preview.createEl("pre", { cls: "agentic-chat-approval-args", text: previewArgs(this.request.args) });
      const blocked = disallowedToolPath(this.request.toolName, this.request.args);
      this.blocked = blocked !== null;
      if (blocked) preview.createEl("p", { cls: "agentic-chat-approval-blocked", text: `This path is not allowed. ${blocked}` });
      else void this.renderPreview(preview);
    }

    this.reasonWrap = this.bodyEl.createDiv({ cls: "agentic-chat-deny-reason" });
    this.reasonWrap.hide();
    this.reasonInput = this.reasonWrap.createEl("textarea", {
      cls: "agentic-chat-deny-reason-input",
      attr: { placeholder: "Optional reason sent to the agent", rows: "2", "aria-label": "Reason for denying" },
    });
    this.reasonInput.addEventListener("keydown", (event) => {
      if (event.isComposing || event.repeat) return;
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        this.deny();
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        this.disarmDeny();
      }
    });
    const reasonActions = this.reasonWrap.createDiv({ cls: "agentic-chat-deny-reason-actions" });
    const cancel = acHook(
      reasonActions.createEl("button", { cls: "agentic-chat-deny-cancel", text: "Cancel", attr: { type: "button" } }),
      "approval-deny-cancel",
    );
    cancel.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.disarmDeny();
    });

    this.actionsEl = this.el.createDiv({ cls: "agentic-chat-approval-actions" });
    const allow = acHook(this.button(allowText(this.request.changes), ["mod-cta"]), "approval-allow");
    allow.addEventListener("click", () => this.finish({ approved: true, remember: false }, "allowed"));
    const always = this.grantCovers() ? this.alwaysButton() : undefined;
    this.denyButton = acHook(this.button("Deny", ["agentic-chat-approval-deny"]), "approval-deny");
    this.denyButton.addEventListener("click", () => {
      if (this.phaseValue === "deny-armed") this.deny();
      else this.armDeny();
    });
    allow.disabled = this.blocked;
    if (always) always.disabled = this.blocked;
    this.actionsEl.createSpan({ cls: "agentic-chat-approval-kbd", text: this.blocked ? "Esc deny" : "⏎ allow · Esc deny" });

    this.el.addEventListener("keydown", (event) => this.onKey(event));
  }

  /** A grant for the chat must not be offered for a call that asks again each time (a recursive delete, a named profile). */
  private grantCovers(): boolean {
    if (this.request.changes) return this.request.changes.small;
    return chatGrantCovers(new Set([this.request.toolName]), this.request.toolName, this.request.args);
  }

  private alwaysButton(): HTMLButtonElement {
    const always = acHook(this.button(this.request.changes ? "Allow small script edits in this chat" : "Allow in this chat", []), "approval-always");
    always.setAttr("title", `Allow now and stop asking for ${grantedToolNames(this.request)} in this chat. Settings keep their own per-tool rules.`);
    always.addEventListener("click", () => this.finish({ approved: true, remember: true }, "always"));
    return always;
  }

  /**
   * The head names the concrete action once the preview knows it: the verb,
   * then the path in accent, as in the design. The head wraps, so a long path
   * is never cut on a phone; the full text also stays in the tooltip.
   */
  private setTitle(verb: string, path: string, tail = ""): void {
    this.titleEl.empty();
    this.titleEl.appendText(`${verb} `);
    const pathEl = this.titleEl.createSpan({ cls: "agentic-chat-approval-path", text: path });
    if (isVaultFolder(this.app, path)) {
      // A folder is not a note: plain text with a folder icon (U3 #4).
      pathEl.addClass("is-folder");
      const icon = createSpan({ cls: "agentic-chat-approval-path-icon", attr: { "aria-hidden": "true" } });
      setIcon(icon, "folder");
      pathEl.prepend(icon);
    }
    if (tail) this.titleEl.appendText(tail);
    this.titleEl.setAttr("title", `${verb} ${path}${tail}`);
  }

  private button(text: string, cls: string[]): HTMLButtonElement {
    return this.actionsEl.createEl("button", { cls: ["agentic-chat-approval-button", ...cls], text, attr: { type: "button" } });
  }

  private onKey(event: KeyboardEvent): void {
    if (this.settled || event.isComposing || event.repeat) return;
    const target = event.target as HTMLElement | null;
    const inField = !!target && (target.tagName === "TEXTAREA" || target.tagName === "INPUT");
    // A button or the "Show SKILL.md" summary keeps its own Enter (activate / toggle);
    // Enter there must never allow the call without the user reading the body.
    const onButton = !!target && (target.tagName === "BUTTON" || target.tagName === "SUMMARY");
    if (event.key === "Enter" && !inField && !onButton) {
      event.preventDefault();
      // With the deny armed, Enter confirms the deny, never an allow.
      if (this.phaseValue === "deny-armed") this.deny();
      else if (!this.blocked) this.finish({ approved: true, remember: false }, "allowed");
    } else if (event.key === "Escape" && !inField) {
      event.preventDefault();
      if (this.phaseValue === "deny-armed") this.disarmDeny();
      else this.armDeny();
    }
  }

  /** Two-step deny: the first Deny or Esc shows an optional reason field. */
  private armDeny(): void {
    if (this.phaseValue !== "open") return;
    this.phaseValue = "deny-armed";
    this.el.setAttribute("data-ac-state", "deny-armed");
    this.reasonWrap.show();
    this.denyButton.setText("Confirm deny");
    this.reasonInput.focus();
    this.options.onChange?.(this);
  }

  private disarmDeny(): void {
    if (this.phaseValue !== "deny-armed") return;
    this.phaseValue = "open";
    this.el.setAttribute("data-ac-state", "open");
    this.reasonWrap.hide();
    this.reasonInput.value = "";
    this.denyButton.setText("Deny");
    this.el.focus({ preventScroll: true });
    this.options.onChange?.(this);
  }

  private deny(): void {
    this.finish({ approved: false, remember: false, reason: this.reasonInput.value.trim() || undefined }, "denied");
  }

  /** The one transition into `settled`; a second call is a no-op. */
  private finish(choice: UserApprovalChoice, outcome: ApprovalOutcome): void {
    if (this.phaseValue === "settled") return;
    this.phaseValue = "settled";
    this.outcomeValue = outcome;
    this.signal?.removeEventListener("abort", this.onAbort);
    this.collapse(outcome);
    this.resolveChoice(choice);
    this.options.onChange?.(this);
  }

  /** The resolved card stays as one muted line, a record of the decision. */
  private collapse(outcome: ApprovalOutcome): void {
    // A settled card gives focus up, so the view can hand it to the next
    // waiting card (or the user's own place) instead of a dead record.
    const active = this.el.ownerDocument.activeElement as HTMLElement | null;
    if (active && this.el.contains(active)) active.blur();
    this.el.addClass("is-resolved");
    this.el.setAttribute("data-ac-state", outcome);
    this.el.removeAttribute("tabindex");
    this.bodyEl.remove();
    this.actionsEl.empty();
    const text: Record<ApprovalOutcome, string> = {
      allowed: this.request.changes ? `Allowed: ${countsText(this.request.changes.changes)}` : "Allowed once",
      always: `Allowed in this chat: ${grantedToolNames(this.request)}`,
      denied: "Denied",
      stopped: "Stopped",
      interrupted: "Interrupted (reload)",
    };
    this.actionsEl.createSpan({ cls: "agentic-chat-approval-outcome", text: text[outcome] });
    this.headIcon.removeClass("is-needs-you");
    this.headIcon.addClass(outcome === "allowed" || outcome === "always" ? "is-done" : "is-error");
    setIcon(this.headIcon, outcome === "allowed" || outcome === "always" ? "check-circle-2" : "x-circle");
  }

  /** Read the target file and render the change; the raw arguments show until then. */
  private async renderPreview(container: HTMLElement): Promise<void> {
    const rawPath = (this.request.args as { path?: unknown })?.path;
    const path = typeof rawPath === "string" ? rawPath : "";
    const needsContent = approvalPreviewNeedsContent(this.request.toolName);
    const normalizedPath = path && needsContent ? normalizeVaultPath(path) : "";
    const target = normalizedPath ? findVaultEntry(this.app, normalizedPath) : null;
    let current: string | null = null;
    if (target instanceof TFile && needsContent) {
      try {
        current = await this.app.vault.cachedRead(target);
      } catch {
        current = null;
      }
    }
    if (this.settled) return;
    const preview = buildEditPreview(this.request.toolName, this.request.args, current);
    if (preview.kind === "none") return;
    const deleteScope =
      preview.kind === "delete" && normalizedPath ? await inspectDeleteScope(this.app, normalizedPath) : null;
    if (this.settled) return;
    container.empty();
    // A concrete preview says what happens, so the generic tool description goes.
    this.descEl?.remove();
    this.renderPreviewBody(container, preview, deleteScope);
  }

  private renderPreviewBody(container: HTMLElement, preview: EditPreview, deleteScope: DeleteScope | null): void {
    if (preview.kind === "rename") {
      this.setTitle("Rename", preview.from, ` → ${preview.to}`);
      return;
    }
    if (preview.kind === "delete") {
      this.setTitle("Move", preview.path, " to trash");
      if (deleteScope?.kind === "error") {
        container.createEl("p", {
          cls: "agentic-chat-approval-summary",
          text: `Cannot preview this folder: ${deleteScope.message}`,
        });
        return;
      }
      if (deleteScope?.kind === "folder") {
        const { itemCount } = deleteScope;
        const recursive = (this.request.args as { recursive?: unknown } | null)?.recursive === true;
        container.createEl("p", {
          cls: "agentic-chat-approval-summary",
          text: `${itemCount} item${itemCount === 1 ? "" : "s"}${recursive ? " · recursive" : ""}`,
        });
        return;
      }
      this.renderDiff(container, preview.content, "");
      return;
    }
    if (preview.kind !== "diff") return;
    this.setTitle(preview.isNew ? "Create" : "Edit", preview.path);
    this.renderDiff(container, preview.before, preview.after, preview.edits);
  }

  /** A line diff, or a short summary when the change is too large. */
  private renderDiff(container: HTMLElement, before: string, after: string, edits?: EditPreviewEdit[]): void {
    if (edits?.length && this.renderExactEditDiff(container, before, edits)) return;
    if (diffTooLarge(before, after)) {
      const beforeLines = before ? before.split("\n").length : 0;
      const afterLines = after ? after.split("\n").length : 0;
      container.createEl("p", { cls: "agentic-chat-approval-summary", text: `Large change: ${beforeLines} → ${afterLines} lines (diff omitted).` });
      return;
    }
    const lines = diffLines(before, after);
    const stat = diffStat(lines);
    container.createEl("p", { cls: "agentic-chat-approval-summary", text: `+${stat.added} −${stat.removed}` });
    const diffEl = container.createDiv({ cls: "agentic-chat-diff-window" });
    let contextBefore = DEFAULT_DIFF_CONTEXT_LINES;
    let contextAfter = DEFAULT_DIFF_CONTEXT_LINES;
    let page = 0;
    const renderWindow = () => {
      const natural = compactDiffLines(lines, { contextBefore, contextAfter });
      const capped = natural.end - natural.start > MAX_DIFF_DISPLAY_LINES;
      let windowed: CompactDiffWindow;
      if (capped) {
        const maxStart = lines.length - MAX_DIFF_DISPLAY_LINES;
        const start = Math.min(maxStart, Math.max(0, natural.start + page));
        const end = start + MAX_DIFF_DISPLAY_LINES;
        windowed = {
          lines: lines.slice(start, end),
          start,
          end,
          total: lines.length,
          hiddenBefore: start,
          hiddenAfter: lines.length - end,
        };
      } else {
        windowed = { ...natural, total: lines.length, hiddenBefore: natural.start, hiddenAfter: lines.length - natural.end };
      }
      diffEl.empty();
      this.renderDiffWindow(diffEl.createEl("pre", { cls: "agentic-chat-diff" }), windowed, {
        expandAbove: () => {
          if (capped) page -= CAPPED_DIFF_PAGE_LINES;
          else contextBefore += DEFAULT_DIFF_CONTEXT_LINES;
          renderWindow();
        },
        expandBelow: () => {
          if (capped) page += CAPPED_DIFF_PAGE_LINES;
          else contextAfter += DEFAULT_DIFF_CONTEXT_LINES;
          renderWindow();
        },
        step: capped ? CAPPED_DIFF_PAGE_LINES : DEFAULT_DIFF_CONTEXT_LINES,
      });
    };
    renderWindow();
  }

  private renderExactEditDiff(container: HTMLElement, before: string, edits: EditPreviewEdit[]): boolean {
    let contextBefore = DEFAULT_DIFF_CONTEXT_LINES;
    let contextAfter = DEFAULT_DIFF_CONTEXT_LINES;
    const initial = buildExactEditPreviewWindow(before, edits, { contextBefore, contextAfter });
    // A huge changed region would make diffLines throw: fall back to the plain
    // path, which shows "Large change … (diff omitted)".
    if (!initial || diffTooLarge(initial.before, initial.after)) return false;
    const stat = diffStat(diffLines(initial.before, initial.after));
    // Where the change lands, as in the design: `+6 −1 · in "Next steps"`.
    // Only when every edit is in the same section; otherwise no hint.
    const sections = new Set(edits.map((edit) => sectionAbove(before, edit.oldText)));
    const [only] = sections;
    const section = sections.size === 1 ? only : undefined;
    const statText = (added: number, removed: number) => `+${added} −${removed}${section ? ` · in "${section}"` : ""}`;
    const summary = container.createEl("p", { cls: "agentic-chat-approval-summary", text: statText(stat.added, stat.removed) });
    const diffEl = container.createDiv({ cls: "agentic-chat-diff-window" });
    const renderWindow = () => {
      const windowed = buildExactEditPreviewWindow(before, edits, { contextBefore, contextAfter });
      if (!windowed) return;
      // The window grew too large to diff: keep what is shown and remove the
      // "Show more" buttons, so no button is left that does nothing.
      if (diffTooLarge(windowed.before, windowed.after)) {
        diffEl.querySelectorAll(".agentic-chat-diff-expand").forEach((button) => button.remove());
        return;
      }
      const lines = diffLines(windowed.before, windowed.after);
      const next = diffStat(lines);
      summary.setText(statText(next.added, next.removed));
      diffEl.empty();
      const pre = diffEl.createEl("pre", { cls: "agentic-chat-diff" });
      if (windowed.hiddenBefore > 0) {
        this.renderDiffExpandButton(pre, "above", Math.min(DEFAULT_DIFF_CONTEXT_LINES, windowed.hiddenBefore), () => {
          contextBefore += DEFAULT_DIFF_CONTEXT_LINES;
          renderWindow();
        });
      }
      renderApprovalDiffLines(pre, lines);
      if (windowed.hiddenAfter > 0) {
        this.renderDiffExpandButton(pre, "below", Math.min(DEFAULT_DIFF_CONTEXT_LINES, windowed.hiddenAfter), () => {
          contextAfter += DEFAULT_DIFF_CONTEXT_LINES;
          renderWindow();
        });
      }
    };
    renderWindow();
    return true;
  }

  private renderDiffWindow(
    container: HTMLElement,
    windowed: CompactDiffWindow,
    callbacks: { expandAbove: () => void; expandBelow: () => void; step: number },
  ): void {
    if (windowed.hiddenBefore > 0) this.renderDiffExpandButton(container, "above", Math.min(callbacks.step, windowed.hiddenBefore), callbacks.expandAbove);
    renderApprovalDiffLines(container, windowed.lines);
    if (windowed.hiddenAfter > 0) this.renderDiffExpandButton(container, "below", Math.min(callbacks.step, windowed.hiddenAfter), callbacks.expandBelow);
  }

  private renderDiffExpandButton(container: HTMLElement, direction: "above" | "below", count: number, onClick: () => void): void {
    const button = container.createEl("button", {
      cls: "agentic-chat-diff-expand",
      text: `Show ${count} more line${count === 1 ? "" : "s"} ${direction}`,
      attr: { type: "button" },
    });
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      onClick();
    });
  }
}

type EditPreviewEdit = NonNullable<Extract<EditPreview, { kind: "diff" }>["edits"]>[number];

/** Render approval diff lines with their own scoped class. */
export function renderApprovalDiffLines(container: HTMLElement, lines: readonly DiffLine[]): void {
  for (const line of lines) {
    container.createDiv({ cls: `agentic-chat-approval-diff-line is-${line.op}`, text: `${diffPrefix(line.op)} ${line.text}` });
  }
}
