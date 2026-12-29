import { setIcon } from "obsidian";
import { isDeclinedRecord, type ApprovalRecord } from "../agent/approval-outcomes";
import { isDeniedOrStoppedResult } from "../agent/denied-results";
import { renderStatusIcon, type ActivityState } from "./status-icon";
import { APPROVAL_RECORD_TEXT, syncRowState, syncStepResult, type StepResult } from "./step-result";
import { SUBAGENT_TOOL_NAME } from "../tools/subagent-tool";
import { isAskUserDetails, middleEllipsis, SOURCE_TOOLS, activeNotePathFromText } from "./assistant-markdown";
import { callPath, formatElapsed, formatShortElapsed, HIDE_RESULT_TOOLS, safeJson, truncateText } from "./format";
import { failedCount, runningLabel, stepRowParts, summarizeSteps, type StepStatus } from "./activity-summary";
import { renderAskUserStep, renderCallSection, renderScriptRunStep } from "./step-card";
import { SubagentChildView, subagentChildren, type SubagentReportTarget } from "./subagent-tree";
import type { SubagentTranscriptEntry } from "../tools/subagent-tool";
import { acHook } from "./test-hooks";
import { ReasoningEntry } from "./reasoning-entry";
import { wireFullTextReveal } from "./path-reveal";

/** How the user settled an approval, as recorded on the step row. */
export type { ApprovalRecord };

/** The line's own state, from the status vocabulary. */
export type { ActivityState };

export interface ActivityLineOptions {
  /** A live turn runs a timer; a replayed one shows no time. */
  live: boolean;
  /** When the wait began (`performance.now` time), for a line rebuilt mid-turn. */
  startedAt?: number;
  onOpenNote?: (path: string) => void;
  /** A folder path renders as plain text with a folder icon, never as a note link. */
  isFolder?: (path: string) => boolean;
  onStopSubagentChild?: (stopId: string) => void;
  /** Open and scroll to a child's matching reported-back block (S2). */
  onScrollToReport?: (target: SubagentReportTarget) => void;
  /** Load a stored child timeline (U5 #12). */
  loadSubagentTimeline?: (artifactId: string) => Promise<SubagentTranscriptEntry[]>;
  /** Called after the line changes height (scroll pinning). */
  onChange?: () => void;
}

interface StepEntry {
  id: string;
  name: string;
  rawArgs: string;
  status: StepStatus;
  startedAt: number;
  row: HTMLElement;
  icon: HTMLElement;
  time: HTMLElement;
  detail: HTMLElement;
  head: HTMLElement;
  /** Denied or stopped: not counted as failed. */
  declined?: boolean;
  result?: StepResult;
  drawn?: boolean;
}

/**
 * One line per timeline segment: `[status] Read 4 notes, edited 1 · 1 failed  12s ›`.
 * A segment is one run of thoughts and tool calls between two texts (U4 #1),
 * so the transcript reads `[steps] text [steps] text` in event order.
 * Collapsed by default; the body holds the reasoning and one compact row per
 * tool call. A waiting approval renders right below it (approvalSlot); once
 * settled, it is a line on its step row.
 */
export class ActivityLine {
  readonly el: HTMLElement;
  /** Where the inline approval card for this turn mounts. */
  readonly approvalSlot: HTMLElement;
  private readonly head: HTMLButtonElement;
  private readonly iconEl: HTMLElement;
  private readonly summaryEl: HTMLElement;
  private readonly stateEl: HTMLElement;
  private readonly failEl: HTMLElement;
  private readonly notRunEl: HTMLElement;
  private notice: string | undefined;
  private readonly timeEl: HTMLElement;
  private readonly body: HTMLElement;
  private readonly stepsEl: HTMLElement;
  private readonly steps = new Map<string, StepEntry>();
  private readonly order: StepEntry[] = [];
  private readonly reasoning: ReasoningEntry[] = [];
  private readonly sourcePathsValue = new Set<string>();
  private readonly stepSourcePath = new Map<string, string>();
  /**
   * `running` ⇄ `needs-you` while the turn is live; `done` and `error` are
   * terminal. `refresh` only derives what the head shows from it (`partial`,
   * or a child that outlives the turn).
   */
  private phase: Exclude<ActivityState, "partial"> = "running";
  private open = false;
  private readonly startedAt: number;
  private timer: number | null = null;
  private iconState: string | null = null;
  /** Step id -> the background child drawn in that row (U5 #2). */
  private readonly childViews = new Map<string, SubagentChildView>();

  constructor(
    parent: HTMLElement,
    private readonly options: ActivityLineOptions,
  ) {
    this.startedAt = options.startedAt ?? performance.now();
    this.el = acHook(parent.createDiv({ cls: "agentic-chat-activity" }), "activity");
    this.head = acHook(
      this.el.createEl("button", { cls: "agentic-chat-activity-head", attr: { type: "button", "aria-expanded": "false" } }),
      "activity-head",
    );
    this.iconEl = this.head.createSpan({ cls: "agentic-chat-status-icon", attr: { "aria-hidden": "true" } });
    this.summaryEl = this.head.createSpan({ cls: "agentic-chat-activity-summary" });
    // Its own span, outside the ellipsis: a long path must never cut "needs you".
    this.stateEl = this.head.createSpan({ cls: "agentic-chat-activity-state" });
    this.failEl = this.head.createSpan({ cls: "agentic-chat-activity-fail" });
    this.notRunEl = this.head.createSpan({ cls: "agentic-chat-activity-not-run" });
    this.timeEl = this.head.createSpan({ cls: "agentic-chat-activity-time" });
    const chevron = this.head.createSpan({ cls: "agentic-chat-activity-chevron", attr: { "aria-hidden": "true" } });
    setIcon(chevron, "chevron-right");
    this.head.addEventListener("click", () => this.setOpen(!this.open));
    this.body = acHook(this.el.createDiv({ cls: "agentic-chat-activity-body" }), "activity-body");
    this.stepsEl = this.body.createDiv({ cls: "agentic-chat-activity-steps" });
    this.approvalSlot = parent.createDiv({ cls: "agentic-chat-approval-slot" });
    if (options.live) {
      this.timer = window.setInterval(() => this.renderTime(), 1000);
    }
    this.refresh();
  }

  get state(): ActivityState {
    return this.phase;
  }

  private get finished(): boolean {
    return this.phase === "done" || this.phase === "error";
  }

  get isOpen(): boolean {
    return this.open;
  }

  /** Vault files read this turn (failed reads excluded): the turn's source chips. */
  get sourcePaths(): ReadonlySet<string> {
    return this.sourcePathsValue;
  }

  get stepCount(): number {
    return this.order.length;
  }

  setOpen(open: boolean): void {
    this.open = open;
    this.el.toggleClass("is-open", open);
    this.head.setAttr("aria-expanded", String(open));
    this.options.onChange?.();
  }

  addReasoning(): ReasoningEntry {
    const entry = new ReasoningEntry(acHook(this.stepsEl.createDiv({ cls: "agentic-chat-thought" }), "thought"));
    this.reasoning.push(entry);
    this.refresh();
    return entry;
  }

  /** The reasoning changed (a delta, a settle, a drop): update the head. */
  touch(): void {
    this.refresh();
  }

  startStep(id: string, name: string, rawArgs: string): void {
    const row = acHook(this.stepsEl.createDiv({ cls: ["agentic-chat-step", "is-running"] }), "step");
    row.setAttribute("data-ac-state", "running");
    const head = row.createDiv({ cls: "agentic-chat-step-head", attr: { role: "button", tabindex: "0", "aria-expanded": "false" } });
    const icon = head.createSpan({ cls: "agentic-chat-status-icon", attr: { "aria-hidden": "true" } });
    const parts = stepRowParts(name, rawArgs);
    head.createSpan({ cls: "agentic-chat-step-name", text: parts.verb });
    if (name.startsWith("mcp__")) head.setAttr("title", name);
    if (parts.arg) {
      const arg = head.createSpan({ cls: "agentic-chat-step-arg", text: parts.arg.length > 48 ? middleEllipsis(parts.arg, 48) : parts.arg });
      arg.setAttr("title", parts.arg);
      const folder = Boolean(parts.path && this.options.isFolder?.(parts.path));
      // Touch has no hover: tap or long-press shows the full path/argument; a
      // linked path swallows the click, a plain argument lets the row toggle run.
      const linked = Boolean(!folder && parts.path && this.options.onOpenNote);
      wireFullTextReveal(arg, parts.arg, { tap: true, swallowClick: linked });
      if (folder) {
        arg.addClass("is-folder");
        setIcon(arg.createSpan({ cls: "agentic-chat-step-arg-icon", attr: { "aria-hidden": "true" } }), "folder");
        arg.prepend(arg.lastChild as Node);
      } else if (parts.path && this.options.onOpenNote) {
        arg.addClass("is-link");
        arg.setAttrs({ role: "link", tabindex: "0" });
        const open = (event: Event) => {
          event.preventDefault();
          event.stopPropagation();
          this.options.onOpenNote?.(parts.path);
        };
        arg.addEventListener("click", open);
        arg.addEventListener("keydown", (event) => {
          if (event.key === "Enter") open(event);
        });
      }
    }
    const time = head.createSpan({ cls: "agentic-chat-step-time" });
    const detail = row.createDiv({ cls: "agentic-chat-step-detail" });
    // A subagent row already names its agent and task; its child entry holds
    // the log, so the call section would repeat both lines (U3 #10).
    if (name !== SUBAGENT_TOOL_NAME) renderCallSection(detail, name, rawArgs);
    const toggle = () => this.toggleStep(entry);
    head.addEventListener("click", toggle);
    head.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        toggle();
      }
    });
    const entry: StepEntry = { id, name, rawArgs, status: "running", startedAt: performance.now(), row, icon, time, detail, head };
    this.steps.set(id, entry);
    this.order.push(entry);
    this.syncStepIcon(entry);
    this.syncExpandable(entry);
    if (SOURCE_TOOLS.has(name)) {
      const path = callPath(rawArgs);
      if (path) {
        this.sourcePathsValue.add(path);
        this.stepSourcePath.set(id, path);
      }
    }
    this.refresh();
  }

  /** Live progress: a subagent tree (per-child stop) or an ask-user state. */
  updateStep(id: string, partial: unknown): void {
    const step = this.steps.get(id);
    if (!step) return;
    const details = (partial as { details?: unknown } | undefined)?.details;
    const children = subagentChildren(details);
    if (children.length > 0) {
      this.childView(step).update(children[0]);
    } else if (isAskUserDetails(details)) {
      // The question card waits at the end of the transcript; the step stays a
      // collapsed row, so the turn's top line never shows it above earlier text (U3 #15).
      renderAskUserStep(step.detail, details);
    }
    this.syncExpandable(step);
    this.refresh();
  }

  /** Whether this segment holds a step that is still waiting for its result. */
  isStepRunning(id: string): boolean {
    return this.steps.get(id)?.status === "running";
  }

  endStep(id: string, result: string, isError: boolean, resultObject?: unknown): void {
    const step = this.steps.get(id);
    if (!step) return;
    // The dispatch call returns at once; the child's own status lives on its row.
    const failed = isError;
    const approval = step.row.dataset.acApproval as ApprovalRecord | undefined;
    step.declined = failed && (isDeclinedRecord(approval) || isDeniedOrStoppedResult(result));
    if (step.name === SUBAGENT_TOOL_NAME && !isError) {
      const children = subagentChildren((resultObject as { details?: unknown } | undefined)?.details);
      if (children.length > 0) this.childView(step).update(children[0]);
    }
    // The waiting block ends with the call: a chat drawn from its history has none.
    step.detail.querySelector(".agentic-chat-step-ask-user")?.remove();
    if (step.name === "run_script") renderScriptRunStep(step.detail, (resultObject as { details?: unknown } | undefined)?.details);
    step.status = failed ? "error" : "done";
    step.row.removeClass("is-running");
    if (!failed) step.row.addClass("is-done");
    step.row.setAttribute("data-ac-state", step.status);
    if (this.options.live) step.time.setText(formatElapsed(performance.now() - step.startedAt));
    this.syncStepIcon(step);
    if (!failed && step.name === "get_active_note") {
      const fromObject = resultObject !== undefined ? callPath(safeJson(resultObject)) : "";
      const path = fromObject || activeNotePathFromText(result);
      if (path) {
        this.sourcePathsValue.add(path);
        this.stepSourcePath.set(id, path);
      }
    }
    if (failed) {
      // A failed call is not a citation; its row opens to show why.
      const path = this.stepSourcePath.get(id);
      if (path) this.sourcePathsValue.delete(path);
      this.setStepOpen(step, true);
    }
    if (failed || (!HIDE_RESULT_TOOLS.has(step.name) && !this.childViews.has(id))) {
      const section = step.detail.createDiv({ cls: "agentic-chat-step-result" });
      const label = section.createDiv({ cls: "agentic-chat-step-section-label" });
      section.createEl("pre", { text: truncateText(result, 4_000) });
      step.result = { section, label, text: result };
      syncStepResult(step);
    }
    this.syncExpandable(step);
    this.refresh();
  }

  /**
   * An approval is waiting below the line: orange, `· needs you`. The approval
   * card lives in approvalSlot, outside the body, so the block stays as the
   * user left it instead of popping open.
   */
  setNeedsYou(needsYou: boolean): void {
    if (!this.finished) this.phase = needsYou ? "needs-you" : "running";
    this.refresh();
  }

  /** The turn ended. `error` marks a turn that ended in an error. */
  finish(options: { error?: boolean } = {}): void {
    if (this.finished) return;
    if (this.timer !== null) window.clearInterval(this.timer);
    this.timer = null;
    for (const step of this.order) {
      // A step without a result when the turn ends (stop, abort) did not finish.
      if (step.status === "running") {
        step.status = "error";
        step.declined = true;
        step.row.removeClass("is-running");
        step.row.setAttribute("data-ac-state", "error");
        this.syncStepIcon(step);
      }
    }
    this.phase = options.error ? "error" : "done";
    this.refresh();
  }

  /** Whether this segment's activity holds a running step (it cannot settle yet). */
  get hasRunningStep(): boolean {
    return this.order.some((step) => step.status === "running");
  }

  hasStep(id: string): boolean {
    return this.steps.has(id);
  }

  /** A redraw mid-turn drew these rows, some before their calls could start. */
  markDrawnSteps(): void {
    for (const step of this.order) step.drawn = step.status === "running";
  }

  /** Whether a call's start finds its row drawn already. Each row answers once, so calls sharing an id keep two. */
  claimDrawnStep(id: string): boolean {
    const step = this.order.find((entry) => entry.id === id && entry.drawn && entry.status === "running");
    if (step) step.drawn = false;
    return step !== undefined;
  }

  /**
   * The user decided on this call's approval card: the card leaves the
   * transcript and the step row keeps one line, `Allowed by you` (U4 #4).
   */
  recordApproval(id: string, outcome: ApprovalRecord): void {
    const step = this.steps.get(id);
    if (!step) return;
    step.row.setAttribute("data-ac-approval", outcome);
    // Under the head, not in the detail: the detail is hidden until the row
    // opens, and an allowed call that succeeds never opens its row.
    let line = step.row.querySelector<HTMLElement>(":scope > .agentic-chat-step-approval");
    if (!line) {
      line = acHook(createDiv({ cls: "agentic-chat-step-approval" }), "step-approval");
      step.head.after(line);
    }
    line.setText(APPROVAL_RECORD_TEXT[outcome]);
    line.toggleClass("is-denied", isDeclinedRecord(outcome));
    // A typed deny reason replaces the result text, so the card's outcome counts too.
    if (isDeclinedRecord(outcome)) step.declined = true;
    this.syncStepIcon(step);
    if (syncStepResult(step)) this.syncExpandable(step);
    this.refresh();
  }

  /** The request behind this segment is being retried ("Server error (503), retry 1 of 2"). */
  setNotice(notice: string | undefined): void {
    this.notice = notice;
    this.refresh();
  }

  dispose(): void {
    if (this.timer !== null) window.clearInterval(this.timer);
    this.timer = null;
    for (const view of this.childViews.values()) view.dispose();
  }

  /**
   * A background child changed after its dispatch call returned (live tick,
   * or its report arrived). False when this segment has no such step.
   */
  updateSubagent(id: string, details: unknown): boolean {
    const step = this.steps.get(id);
    const child = subagentChildren(details)[0];
    if (!step || !child) return false;
    this.childView(step).update(child);
    this.syncExpandable(step);
    this.refresh();
    return true;
  }

  /** Settle replayed rows whose child no longer runs (review of #431). */
  settleOrphanedChildren(isRunning: (childId: string) => boolean): void {
    for (const view of this.childViews.values()) {
      const id = view.childId;
      if (view.isRunning && (!id || !isRunning(id))) view.markInterrupted();
    }
    this.refresh();
  }

  /** Whether a background child still runs in this segment (its row keeps a clock). */
  get hasRunningChild(): boolean {
    return [...this.childViews.values()].some((view) => view.isRunning);
  }

  private childView(step: StepEntry): SubagentChildView {
    let view = this.childViews.get(step.id);
    if (!view) {
      view = new SubagentChildView(
        { row: step.row, icon: step.icon, head: step.head, time: step.time, detail: step.detail, toolCallId: step.id },
        {
          live: this.options.live,
          onStopSubagentChild: this.options.onStopSubagentChild,
          onScrollToReport: this.options.onScrollToReport,
          loadTimeline: this.options.loadSubagentTimeline,
          onChange: () => this.options.onChange?.(),
        },
      );
      this.childViews.set(step.id, view);
    }
    return view;
  }

  private toggleStep(step: StepEntry): void {
    if (!step.row.hasClass("is-expandable")) return;
    this.setStepOpen(step, !step.row.hasClass("is-open"));
    this.options.onChange?.();
  }

  private setStepOpen(step: StepEntry, open: boolean): void {
    step.row.toggleClass("is-open", open);
    step.head.setAttr("aria-expanded", String(open));
  }

  private syncExpandable(step: StepEntry): void {
    step.row.toggleClass("is-expandable", step.detail.childElementCount > 0);
  }

  private syncStepIcon(step: StepEntry): void {
    syncRowState(step);
    // A subagent row's icon follows its child, which outlives the dispatch call.
    if (!this.childViews.has(step.id)) renderStatusIcon(step.icon, step.declined ? "partial" : step.status);
  }

  private renderTime(): void {
    if (!this.options.live) return;
    this.timeEl.setText(formatShortElapsed(performance.now() - this.startedAt));
  }

  private refresh(): void {
    const notRun = this.order.filter((step) => step.status === "error" && step.declined).length;
    // A background child outlives its dispatch call: the line follows it (SUB-10).
    const children = this.order.map((step) => (step.status === "done" ? this.childViews.get(step.id)?.status : undefined));
    const childRunning = children.some((status) => status === "running" || status === "queued");
    const stopped = children.filter((status) => status === "aborted").length;
    const childFailed = children.filter((status) => status === "error").length;
    // Finished, but not all of it happened: never plain green (TURN-15).
    let state: ActivityState = this.phase;
    if (childRunning && state !== "needs-you") state = "running";
    else if (state === "done" && childFailed > 0) state = "error";
    else if (state === "done" && notRun + stopped > 0) state = "partial";
    this.el.setAttribute("data-ac-state", state);
    for (const name of ["running", "needs-you", "done", "partial", "error"]) this.el.toggleClass(`is-${name}`, state === name);
    if (this.iconState !== state) {
      this.iconState = state;
      renderStatusIcon(this.iconEl, state);
    }
    const steps = this.order.map((step) => ({
      name: step.name,
      rawArgs: step.rawArgs,
      status: step.status,
      declined: step.declined,
      childRunning: this.childViews.get(step.id)?.isRunning,
    }));
    const summary = summarizeSteps(steps);
    const running = [...this.order].reverse().find((step) => step.status === "running");
    let text: string;
    if (state === "needs-you") text = summary || (running ? runningLabel(running.name, running.rawArgs) : "Waiting");
    else if (state === "running") text = running ? runningLabel(running.name, running.rawArgs) : summary || "Thinking…";
    else text = summary || (this.reasoning.some((entry) => entry.text.trim()) ? "Thought" : "");
    this.summaryEl.setText(text);
    this.stateEl.setText(state === "needs-you" ? "· needs you" : state === "running" && this.notice ? `· ${this.notice}` : "");
    const failed = failedCount(steps) + childFailed;
    // A dot separates parts, so the first one has none.
    const dot = (before: boolean) => (before ? "· " : "");
    this.failEl.setText(failed > 0 ? `${dot(!!text)}${failed} failed` : "");
    const unfinished = [notRun > 0 ? `${notRun} not run` : "", stopped > 0 ? `${stopped} stopped` : ""].filter(Boolean).join(" · ");
    this.notRunEl.setText(unfinished ? `${dot(!!text || failed > 0)}${unfinished}` : "");
    this.renderTime();
    // A finished turn with no tool call and no reasoning has nothing to show.
    const empty = this.finished && this.order.length === 0 && !this.reasoning.some((entry) => entry.text.trim());
    this.el.toggleClass("is-hidden", empty);
    this.options.onChange?.();
  }
}

export { formatShortElapsed, renderStatusIcon };
