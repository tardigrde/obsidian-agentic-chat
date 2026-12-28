import { setIcon } from "obsidian";
import type { SubagentChildStatus, SubagentTranscriptEntry } from "../tools/subagent-tool";
import { describeCall, formatCost, formatShortElapsed, safeJson, subagentModelLine } from "./format";
import { acHook } from "./test-hooks";

const SUBAGENT_STATUS_LABEL: Record<SubagentChildStatus["status"], string> = {
  queued: "queued",
  running: "running…",
  done: "done",
  error: "failed",
  aborted: "stopped",
};

/** Extract the child statuses from a subagent details payload, or [] when absent/malformed. */
export function subagentChildren(details: unknown): SubagentChildStatus[] {
  const shaped = details as { kind?: string; children?: unknown } | undefined;
  if (shaped?.kind !== "subagent" || !Array.isArray(shaped.children)) return [];
  return shaped.children.filter(
    (child): child is SubagentChildStatus =>
      !!child &&
      typeof child === "object" &&
      typeof (child as { agent?: unknown }).agent === "string" &&
      typeof (child as { status?: unknown }).status === "string",
  );
}

/**
 * Whether a subagent dispatch's settled child statuses force the step to render
 * as failed. A stopped (or timed-out) dispatch returns a NORMAL tool result —
 * so the parent won't re-dispatch — but the UI must still read it as stopped.
 * Accepts both shapes: the live tool result object and replay's wrapped
 * persisted details (`{ details }`).
 */
export function subagentResultForcesError(resultObject: unknown): boolean {
  const children = subagentChildren((resultObject as { details?: unknown } | undefined)?.details);
  return children.some((child) => child.status === "error" || child.status === "aborted");
}

/** What the row's Report ↓ link points at: its block, or the report when no block exists yet. */
export interface SubagentReportTarget {
  childId?: string;
  toolCallId?: string;
  agent?: string;
  summary?: string;
  artifactId?: string;
}

export interface SubagentChildViewOptions {
  /** A live view runs the row clock while the child runs; a replayed one shows the child's own time. */
  live: boolean;
  onStopSubagentChild?: (stopId: string) => void;
  /** Open and scroll to the matching reported-back block (S2); without one, open the report itself. */
  onScrollToReport?: (target: SubagentReportTarget) => void;
  /** Load a stored child timeline (U5 #12): the live one is gone after a reload. */
  loadTimeline?: (artifactId: string) => Promise<SubagentTranscriptEntry[]>;
  onChange?: () => void;
}

/** The parts of a step row the child view fills in. */
export interface SubagentStepSlots {
  row: HTMLElement;
  icon: HTMLElement;
  head: HTMLElement;
  time: HTMLElement;
  detail: HTMLElement;
  /** The dispatch tool call id, matched with the child id by the Report ↓ link (S2). */
  toolCallId?: string;
}

/**
 * One background child, drawn in its own `subagent` step row (U5 #2, #3): the
 * row's icon, clock, and Stop follow the child, not the dispatch call (which
 * returns at once). The row opens to the child's own timeline and report.
 * There is no separate "Subagents" section any more.
 */
export class SubagentChildView {
  private child: SubagentChildStatus | null = null;
  private readonly startedAt = performance.now();
  private timer: number | null = null;
  private readonly metaEl: HTMLElement;
  private readonly log: HTMLElement;
  private readonly stateEl: HTMLElement;
  private stopBtn: HTMLButtonElement | null = null;
  private reportLink: HTMLButtonElement | null = null;
  private stopReasonEl: HTMLElement | null = null;
  private timelineRequested = false;

  constructor(
    private readonly slots: SubagentStepSlots,
    private readonly options: SubagentChildViewOptions,
  ) {
    slots.row.addClass("is-subagent");
    this.stateEl = createSpan({ cls: "agentic-chat-subagent-status" });
    slots.time.before(this.stateEl);
    this.metaEl = slots.detail.createDiv({ cls: "agentic-chat-subagent-meta" });
    this.log = acHook(slots.detail.createDiv({ cls: "agentic-chat-subagent-log" }), "subagent-log");
  }

  /** The child id the row shows, if known. */
  get childId(): string | undefined {
    return this.child?.childId;
  }

  /**
   * A replayed row says "running" but no child of this chat runs it (a reload,
   * or a session saved while it ran): it can never settle, so it reads stopped.
   */
  markInterrupted(): void {
    if (!this.child || !this.isRunning) return;
    this.update({ ...this.child, status: "aborted", summary: "Stopped: the chat was reloaded or the session changed before it finished." });
  }

  get status(): SubagentChildStatus["status"] | undefined {
    return this.child?.status;
  }

  /** The child is still running (its row spins; the turn may end without it). */
  get isRunning(): boolean {
    return this.child?.status === "running" || this.child?.status === "queued";
  }

  update(child: SubagentChildStatus): void {
    // A report or a replayed result may carry less (no live transcript): keep what the live view showed.
    const transcript = child.transcript ?? this.child?.transcript;
    this.child = { ...child, ...(transcript ? { transcript } : {}) };
    const status = this.child.status;
    const running = this.isRunning;
    this.slots.row.dataset.childStatus = status;
    this.slots.row.toggleClass("is-child-running", running);
    renderChildIcon(this.slots.icon, status);
    this.stateEl.setText(running ? "" : SUBAGENT_STATUS_LABEL[status] ?? String(status));
    this.renderStop();
    this.renderLog();
    this.maybeLoadTimeline();
    if (running && this.options.live && this.timer === null) {
      this.timer = window.setInterval(() => this.renderTime(), 1000);
    }
    if (!running && this.timer !== null) {
      window.clearInterval(this.timer);
      this.timer = null;
    }
    this.renderTime();
    this.options.onChange?.();
  }

  dispose(): void {
    if (this.timer !== null) window.clearInterval(this.timer);
    this.timer = null;
  }

  private maybeLoadTimeline(): void {
    const child = this.child;
    const id = child?.timelineArtifactId;
    if (!child || !id || this.timelineRequested || this.isRunning || (child.transcript?.length ?? 0) > 0 || !this.options.loadTimeline) return;
    this.timelineRequested = true;
    this.options.loadTimeline(id).then(
      (entries) => {
        if (!this.child || (this.child.transcript?.length ?? 0) > 0) return;
        this.child = { ...this.child, transcript: entries };
        this.renderLog();
        this.options.onChange?.();
      },
      () => undefined,
    );
  }

  private renderTime(): void {
    const child = this.child;
    if (!child) return;
    const ms = child.durationMs ?? (this.isRunning && this.options.live ? performance.now() - this.startedAt : undefined);
    const cost = subagentMetaText(child);
    this.slots.time.setText([ms !== undefined && ms >= 1000 ? formatShortElapsed(ms) : "", cost].filter(Boolean).join(" · "));
  }

  private renderStop(): void {
    const child = this.child;
    // Saved details carry no stopId (the dispatch result, a redraw); it is the child id.
    const id = child?.stopId ?? child?.childId;
    const wanted = this.isRunning && !!id && !!this.options.onStopSubagentChild;
    if (!wanted) {
      this.stopBtn?.remove();
      this.stopBtn = null;
      return;
    }
    if (this.stopBtn) return;
    const button = acHook(
      createEl("button", { cls: "agentic-chat-subagent-stop", text: "Stop", attr: { type: "button" } }),
      "subagent-stop",
    );
    button.setAttr("aria-label", `Stop subagent ${child?.agent}`);
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.options.onStopSubagentChild?.(id);
    });
    this.slots.time.after(button);
    this.stopBtn = button;
  }

  /** The child's own timeline: one line per tool call, then its Report ↓ link. */
  private renderLog(): void {
    const child = this.child as SubagentChildStatus;
    const log = this.log;
    this.metaEl.setText(subagentModelLine(child.model, child.effort));
    const entries = child.transcript ?? [];
    const rendered = Number(log.dataset.rendered ?? "0");
    for (let i = rendered; i < entries.length; i++) appendLogEntry(log, entries[i]);
    if (entries.length > rendered) log.dataset.rendered = String(entries.length);
    if (!this.isRunning) {
      const outcome = child.status === "done" ? "done" : "error";
      for (const line of Array.from(log.querySelectorAll<HTMLElement>(".agentic-chat-subagent-tool.is-running"))) {
        settleToolLine(line, outcome);
      }
    }
    if (log.childElementCount === 0 && this.isRunning) {
      log.createDiv({ cls: "agentic-chat-subagent-empty", text: "Starting…" });
    } else if (!this.isRunning || log.childElementCount > 1) {
      // A settled child with no tool lines keeps no "Starting…" placeholder.
      log.querySelector(".agentic-chat-subagent-empty")?.remove();
    }
    this.renderStopReason();
    this.renderReportLink();
  }

  /** A stopped child keeps its stop reason visible on the row after a reload (#578 SC-4). */
  private renderStopReason(): void {
    const reason = this.child?.status === "aborted" ? (this.child.summary ?? "") : "";
    if (!reason) {
      this.stopReasonEl?.remove();
      this.stopReasonEl = null;
      return;
    }
    if (!this.stopReasonEl) {
      this.stopReasonEl = createDiv({ cls: "agentic-chat-subagent-stop-reason" });
      this.log.after(this.stopReasonEl);
    }
    this.stopReasonEl.setText(reason);
  }

  /** S2: a settled child's row links to its reported-back block; running rows have none. */
  private renderReportLink(): void {
    const child = this.child;
    if (!child) return;
    if (this.isRunning) {
      this.reportLink?.remove();
      this.reportLink = null;
      return;
    }
    if (this.reportLink) return;
    const link = acHook(
      createEl("button", { cls: "agentic-chat-subagent-report-link", text: "Report ↓", attr: { type: "button" } }),
      "subagent-report-link",
    );
    link.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      const child = this.child;
      this.options.onScrollToReport?.({
        childId: child?.childId,
        toolCallId: this.slots.toolCallId,
        agent: child?.agent,
        summary: child?.summary,
        artifactId: child?.artifactId,
      });
    });
    this.slots.detail.appendChild(link);
    this.reportLink = link;
  }
}

/** The steps a child's artifact stored; anything else reads as none. */
export function parseSubagentTimeline(text: string): SubagentTranscriptEntry[] {
  const parsed: unknown = JSON.parse(text);
  return Array.isArray(parsed) ? (parsed as SubagentTranscriptEntry[]) : [];
}

function appendLogEntry(log: HTMLElement, entry: SubagentTranscriptEntry): void {
  // S1: the row shows tool lines only; old stored timelines may still carry text entries.
  if (entry.type === "text") return;
  log.querySelector(".agentic-chat-subagent-empty")?.remove();
  if (entry.status === "end") {
    // The newest still-running line for this tool settles.
    const open = Array.from(log.querySelectorAll<HTMLElement>(".agentic-chat-subagent-tool.is-running")).filter(
      (line) => line.dataset.tool === entry.name,
    );
    const line = open.at(0);
    if (line) settleToolLine(line, entry.isError ? "error" : "done");
    return;
  }
  const line = log.createDiv({ cls: ["agentic-chat-subagent-tool", "is-running"] });
  line.dataset.tool = entry.name;
  renderChildIcon(line.createSpan({ cls: "agentic-chat-status-icon", attr: { "aria-hidden": "true" } }), "running");
  line.createSpan({ cls: "agentic-chat-subagent-tool-label", text: describeCall(entry.name, safeJson(entry.args ?? {})) });
}

function settleToolLine(line: HTMLElement, outcome: "done" | "error"): void {
  line.removeClass("is-running");
  line.addClass(outcome === "error" ? "is-error" : "is-done");
  const icon = line.querySelector<HTMLElement>(".agentic-chat-status-icon");
  if (icon) renderChildIcon(icon, outcome);
  const label = line.querySelector<HTMLElement>(".agentic-chat-subagent-tool-label");
  if (label?.textContent?.startsWith("Running ")) label.setText(label.textContent.slice("Running ".length));
}

function renderChildIcon(el: HTMLElement, status: SubagentChildStatus["status"]): void {
  el.empty();
  el.removeClasses(["is-running", "is-done", "is-error", "is-needs-you"]);
  if (status === "running" || status === "queued") {
    el.addClass("is-running");
    el.createSpan({ cls: "agentic-chat-spinner" });
    return;
  }
  const ok = status === "done";
  el.addClass(ok ? "is-done" : "is-error");
  setIcon(el, ok ? "check-circle-2" : "alert-circle");
}

function subagentMetaText(child: SubagentChildStatus): string {
  if (child.status === "queued" || child.status === "running") return "";
  if (child.usage && child.usage.costUsd > 0) return formatCost(child.usage.costUsd);
  return "";
}
