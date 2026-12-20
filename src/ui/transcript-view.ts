import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ImageContent, Usage } from "@earendil-works/pi-ai";
import { type App, type Component } from "obsidian";
import { lastIndex } from "../utils/last-index";
import { AssistantBubble } from "./assistant-bubble";
import { ActivityLine, type ApprovalRecord } from "./activity-line";
import type { ApprovalCard } from "./approval-card";
import { FOLDER_PREFIX } from "./autocomplete";
import { stripContextPreamble } from "./composer-input";
import type { ContextAttachment } from "./context-attachments";
import { addCompactionResult, renderCompactionPanel } from "./info-panel-renderer";
import {
  assistantUsage,
  collectToolResults,
  messageImages,
  messageText,
  textAroundToolCalls,
  thinkingText,
  toolCalls,
  type MessageImageLite,
  type ToolResultLite,
} from "../agent/message-content";
import { acHook } from "./test-hooks";
import { PendingUserSlots } from "./pending-user-slots";
import { renderUserBubble } from "./user-message";
import { addUsage, emptyUsage } from "../agent/usage";
import { subagentDetailsUsage } from "../agent/session-usage";
import { formatTurnMeta, truncateText } from "./format";
import { isSubagentReportMessage, parseSubagentReport, reportChildDetails } from "../agent/subagent-reports";
import { attachedPaths } from "../agent/prompt-context";
import { stoppedChildDetails, unreportedStoppedChildren, type AgentProblem } from "../agent/agent-problems";
import { unwrapToolOutput } from "../tools/tool-output-wrapper";
import type { SubagentTranscriptEntry } from "../tools/subagent-tool";
import { openRenderedExternalLink } from "./rendered-link";
import { ScrollPin } from "./scroll-pinning";
import { isSummaryMessage } from "../agent/compaction";
import { isVaultFolder, openVaultPath } from "./vault-open";

/** What the user sees for a sent prompt on replay: slash commands keep their short command line (A02-M25). */
function promptDisplayText(text: string): string {
  const stripped = stripContextPreamble(text);
  const skill = /^<skill name="([^"]+)"[\s\S]*?(?:\n<\/skill>|$)([\s\S]*)$/.exec(stripped);
  if (skill) {
    const tail = skill[2].trim();
    return `/skill ${skill[1]}${tail ? ` ${tail}` : ""}`;
  }
  const agent = /^Use the subagent tool to delegate this task to the "([^"]+)" subagent: ([\s\S]*)$/.exec(stripped);
  if (agent) return `/agent ${agent[1]} ${agent[2].trim()}`;
  if (stripped.startsWith("Curate this vault's standing-instructions file for the agentic-chat agent.")) {
    const extra = /<instructions>\n([\s\S]*?)\n<\/instructions>/.exec(stripped)?.[1]?.trim();
    return extra ? `/init ${extra}` : "/init";
  }
  if (stripped.startsWith("Persist this user-provided standing instruction for future agentic-chat turns.")) {
    const instruction = /<instruction>\n([\s\S]*?)\n<\/instruction>/.exec(stripped)?.[1]?.trim();
    if (instruction) return `# ${instruction}`;
  }
  return stripped;
}

/** Settled approvals kept for a re-render: a long session does not grow this map without end. */
const MAX_APPROVAL_OUTCOMES = 200;

/** What the transcript needs from the chat view that owns it. */
export interface TranscriptViewHost {
  readonly app: App;
  /** Owns the markdown rendered into assistant bubbles. */
  readonly component: Component;
  renderEmptyState(): void;
  beginEdit(index: number, text: string, el: HTMLElement): void;
  retryLast(messageId?: number): void;
  abortSubagentChild(id: string): void;
  openSubagentReport?(artifactId: string, title: string): void;
  loadSubagentTimeline?(artifactId: string): Promise<SubagentTranscriptEntry[]>;
  /** Whether a background child of this chat still runs; a replayed row without one is interrupted. */
  isSubagentRunning?(childId: string): boolean;
  /** Whether the tab that owns this transcript has a turn in flight. */
  isStreaming?(): boolean;
  isWebEnabled?(): boolean;
}

/**
 * The messages pane of one chat view: history replay, the live assistant
 * bubble, user bubbles, and scroll pinning. The view's tabs share it; a tab
 * switch re-renders the transcript.
 */
export class TranscriptView {
  private bubble: AssistantBubble | null = null;
  // The open segment of the current turn: one activity line per run of steps
  // between two texts (U4 #1). A turn reads `[steps] text [steps] text`.
  private activity: ActivityLine | null = null;
  private retryNotice: string | undefined;
  private waitingBubble: AssistantBubble | null = null; // mounted by a redraw, before its message_start
  private turnSegments: ActivityLine[] = [];
  /** Files a child read, from its report: cited under the answer of the turn it lands in (U5 #14). */
  private readonly reportSources = new Set<string>();
  /** Every segment on screen: a background child's row may sit in an earlier turn (U5 #1). */
  private readonly allSegments = new Set<ActivityLine>();
  // Bubbles created in the open segment: once one has text, the next step opens a new segment.
  private segmentBubbles: AssistantBubble[] = [];
  private turnLive = false;
  private turnBubbles: AssistantBubble[] = [];
  // Settled approvals by tool call id, so a re-render (tab switch) keeps the record line.
  private approvalOutcomes = new Map<string, ApprovalRecord>();
  private turnError = false;
  private readonly pendingUserSlots = new PendingUserSlots();
  // Usage of the current turn (every assistant message since the last user
  // message), shown as the per-answer meta. A live run also times itself.
  private turnUsage: Usage | null = null;
  // Text the message in flight wrote after a tool call: shown below that call's row once it starts.
  private textAfter: { texts: Map<string, string>; canRetry: boolean; live: boolean; copyText: string } | null = null;
  private runStartedAt: number | null = null;
  /** Set while a redraw rebuilds the turn in flight: its activity keeps the turn's clock. */
  private turnClock: number | undefined;
  /** Notes attached to the turn's prompts: source chips, like the notes it read. */
  private readonly attachedSources = new Set<string>();
  private readonly pin: ScrollPin;

  constructor(
    private readonly messagesEl: HTMLElement,
    private readonly host: TranscriptViewHost,
  ) {
    this.pin = new ScrollPin(messagesEl);
  }
  /** agent_start: drop the previous run's bubble. */
  beginRun(): void {
    this.bubble?.dispose();
    this.bubble = null;
    // A re-render during this run (tab switch) left its activity open; keep it.
    if (!this.activity) {
      this.turnUsage = null;
      this.startTurn(true);
    }
    this.runStartedAt = performance.now();
  }

  /** A new turn: its first segment, then the turn's messages below it. */
  private startTurn(live: boolean): ActivityLine {
    this.finishTurn();
    this.turnBubbles = [];
    this.turnError = false;
    this.turnLive = live;
    return this.openSegment();
  }

  /** The next segment of the turn: a fresh activity line at the end of the transcript. */
  private openSegment(): ActivityLine {
    const previous = this.activity;
    // The earlier segment's steps are over: settle its line (spinner, clock).
    if (previous && !previous.hasRunningStep) previous.finish();
    const segment = new ActivityLine(this.messagesEl, {
      live: this.turnLive,
      startedAt: this.turnClock,
      onOpenNote: (path) => openVaultPath(this.host.app, path),
      isFolder: (path) => isVaultFolder(this.host.app, path),
      onStopSubagentChild: (id) => this.host.abortSubagentChild(id),
      onOpenSubagentReport: (artifactId, title) => this.host.openSubagentReport?.(artifactId, title),
      loadSubagentTimeline: (artifactId) => this.host.loadSubagentTimeline?.(artifactId) ?? Promise.resolve([]),
      onChange: () => this.scrollToBottom(),
    });
    this.allSegments.add(segment);
    segment.setNotice(this.retryNotice);
    this.activity = segment;
    this.turnSegments.push(segment);
    this.segmentBubbles = [];
    return segment;
  }

  /** The turn is over: settle its segments and put its sources under the answer. */
  private finishTurn(): void {
    const segments = this.turnSegments;
    if (segments.length === 0 && !this.activity) return;
    // A call that never started (stopped first) still shows the text after it, at the end.
    for (const id of [...(this.textAfter?.texts.keys() ?? [])]) this.placeTextAfter(id);
    this.activity = null;
    this.turnSegments = [];
    this.segmentBubbles = [];
    segments.forEach((segment, index) => segment.finish({ error: this.turnError && index === segments.length - 1 }));
    const sources = new Set<string>([...this.attachedSources, ...this.reportSources]);
    this.attachedSources.clear();
    this.reportSources.clear();
    for (const segment of segments) for (const path of segment.sourcePaths) sources.add(path);
    const answer = [...this.turnBubbles].reverse().find((bubble) => bubble.hasText) ?? this.turnBubbles.at(-1);
    answer?.renderSourceChips(sources);
    this.turnBubbles = [];
  }

  /** The open segment of the turn in flight, if any. */
  get currentActivity(): ActivityLine | null {
    return this.activity;
  }

  /**
   * A waiting approval shows below the open segment, outside its block. A
   * settled one leaves the transcript: its step row keeps one line,
   * `Allowed by you` or `Denied by you` (U4 #4).
   */
  mountApproval(card: ApprovalCard): void {
    if (card.settled) {
      this.recordApproval(card);
      return;
    }
    const slot = this.activity?.approvalSlot ?? this.messagesEl;
    if (card.el.parentElement !== slot) slot.appendChild(card.el);
    this.activity?.setNeedsYou(true);
    this.scrollToBottom({ force: true });
  }

  /**
   * One card settled: record the decision on its step row and drop the card.
   * A card with no step row to hold it (no call id) stays as its one-line record.
   */
  recordApproval(card: ApprovalCard): void {
    const outcome = card.outcome;
    const id = card.toolCallId;
    const segment = id ? this.turnSegments.find((candidate) => candidate.hasStep(id)) : undefined;
    if (outcome && id) this.rememberApprovalOutcome(id, outcome);
    if (outcome && id && segment) {
      card.el.remove();
      segment.recordApproval(id, outcome);
      return;
    }
    if (!card.el.isConnected) (this.activity?.approvalSlot ?? this.messagesEl).appendChild(card.el);
  }

  /**
   * A call settled with no card (a rule blocked it): show the record on its
   * live row, as replay will.
   */
  recordApprovalOutcome(id: string, outcome: ApprovalRecord): void {
    this.rememberApprovalOutcome(id, outcome);
    this.applyApprovalRecord(id);
  }

  private rememberApprovalOutcome(id: string, outcome: ApprovalRecord): void {
    this.approvalOutcomes.delete(id);
    this.approvalOutcomes.set(id, outcome);
    if (this.approvalOutcomes.size > MAX_APPROVAL_OUTCOMES) {
      const oldest = this.approvalOutcomes.keys().next().value;
      if (oldest !== undefined) this.approvalOutcomes.delete(oldest);
    }
  }

  private applyApprovalRecord(id: string): void {
    const outcome = this.approvalOutcomes.get(id);
    if (!outcome) return;
    const segment = this.turnSegments.find((candidate) => candidate.hasStep(id));
    segment?.recordApproval(id, outcome);
  }

  /** Every approval settled: the activity line drops its needs-you state. */
  approvalSettled(): void {
    this.activity?.setNeedsYou(false);
  }

  setRetryNotice(notice: string | undefined): void {
    this.retryNotice = notice;
    this.activity?.setNotice(notice);
  }

  /** message_start for an assistant message. */
  beginAssistantMessage(): void {
    // A redraw mid-run already mounted this message's bubble: keep it.
    if (this.waitingBubble === this.bubble && this.bubble) {
      this.waitingBubble = null;
      return;
    }
    this.bubble?.dispose();
    this.bubble = this.newBubble();
    // The Thinking pill IS the turn's status: mount it immediately so any
    // latency between here and the first token reads as "Thinking…".
    this.bubble.beginThinking();
  }

  /** A background child changed: update its row, wherever its turn is (U5 #1). */
  updateSubagent(toolCallId: string, details: unknown): void {
    for (const segment of this.allSegments) if (segment.updateSubagent(toolCallId, details)) return;
  }

  /**
   * A child's report reached the parent: a small event line, not the user's
   * bubble. It closes the turn before it, live and on replay, so the parent's
   * later steps land below it and the report's sources belong to the turn it
   * starts (#593 R1). `settleRow` also gives the row its final state (history
   * replay; live, the row already settled through `updateSubagent`).
   */
  private renderSubagentReport(text: string, settleRow: boolean): boolean {
    const report = parseSubagentReport(text);
    if (!report) return false;
    this.finishTurn();
    // A report starts the next turn's meta: the dispatch turn's usage must not
    // count again in it on replay (A02-M20).
    this.turnUsage = null;
    const body = unwrapToolOutput(report.body);
    for (const path of report.sources ?? []) this.reportSources.add(path);
    if (settleRow) this.updateSubagent(report.toolCallId, reportChildDetails(report, body));
    const el = acHook(this.messagesEl.createEl("details", { cls: ["agentic-chat-subagent-event", `is-${report.status}`] }), "subagent-event");
    const label = report.status === "done" ? "reported back" : report.status === "aborted" ? "was stopped" : "failed";
    el.createEl("summary", { text: `Subagent ${report.agent} (${report.childId}) ${label}` });
    el.createEl("pre", { text: truncateText(body, 4_000) });
    this.scrollToBottom();
    return true;
  }

  /** message_end for a user message: skip the one this view already rendered. */
  endUserMessage(message: AgentMessage): void {
    if (this.renderSubagentReport(messageText(message), false)) return;
    const attached = this.collectAttached(message);
    if (!this.pendingUserSlots.take())
      this.renderUserMessage(promptDisplayText(messageText(message)), attached, undefined, {
        historyImages: messageImages(message),
      });
  }

  /** The attachments a stored prompt names, for its label; the notes among them become sources. */
  private collectAttached(message: AgentMessage): string[] {
    return attachedPaths(messageText(message)).map(({ path, folder }) => {
      if (folder) return `${FOLDER_PREFIX}${path}`;
      this.attachedSources.add(path);
      return path;
    });
  }

  /** agent_end: settle a bubble that never got final text. */
  endRun(): void {
    this.bubble?.finalizeWithoutText();
    this.finishTurn();
    this.runStartedAt = null;
  }

  /** Forget the live bubble without disposing it (the next render replaces the DOM). */
  forgetBubble(): void {
    this.bubble = null;
  }

  dispose(): void {
    this.resetSegments();
    this.pin.dispose();
  }

  /** Drop every bubble and activity segment (a redraw or the view closing). */
  private resetSegments(): void {
    this.destroyMountedBubbles();
    for (const segment of this.allSegments) segment.dispose();
    this.allSegments.clear();
    this.activity?.dispose();
    this.activity = null;
    this.turnSegments = [];
    this.bubble = null;
    this.textAfter = null;
    this.attachedSources.clear();
  }

  /** The Compact card of the last redraw, for the `/compact` result line. */
  private compactionCard: HTMLElement | null = null;

  /**
   * Move the Compact card below the `/compact` bubble and add the result to
   * it. False when the redraw showed no summary.
   */
  showCompactionResult(result: string): boolean {
    const card = this.compactionCard;
    if (!card?.isConnected) return false;
    addCompactionResult(card, result);
    this.messagesEl.appendChild(card);
    this.scrollToBottom({ force: true });
    return true;
  }

  /** Every bubble whose DOM is in `messagesEl`; destroyed when that DOM is cleared. */
  private readonly mountedBubbles = new Set<AssistantBubble>();

  private destroyMountedBubbles(): void {
    for (const bubble of this.mountedBubbles) bubble.destroy();
    this.mountedBubbles.clear();
  }

  /**
   * Rebuild the pane. `approvals` are the session's recorded approval outcomes
   * (from its audit events), so a replayed row shows the same "Denied by you"
   * or "Blocked by your settings" line, and failed count, as the live row did.
   * The session holds every record, so it replaces the live cache, uncapped.
   */
  renderTranscript(messages: AgentMessage[], approvals?: ReadonlyMap<string, ApprovalRecord>, problems: readonly AgentProblem[] = []): void {
    if (approvals) this.approvalOutcomes = new Map(approvals);
    const streaming = this.host.isStreaming?.() ?? false;
    const liveSnapshot = streaming ? this.bubble?.liveSnapshot() : undefined;
    this.pin.reset();
    this.resetSegments();
    // The DOM is rebuilt, so no earlier local render is pending its message_end.
    // Leaving the count here makes a later externally delivered user message
    // reuse the skipped-render slot and disappear from the transcript.
    this.pendingUserSlots.clear();
    this.segmentBubbles = [];
    this.turnBubbles = [];
    this.messagesEl.empty();
    this.reportSources.clear();
    this.turnUsage = null;
    const toolResults = collectToolResults(messages);
    const lastPrompt = streaming ? lastIndex(messages, (message) => message.role === "user" && !isSubagentReportMessage(message)) : -1;
    const lastAssistant = lastIndex(messages, (message) => message.role === "assistant");
    let rendered = 0;
    this.compactionCard = null;
    // The model reads the summary first, but the reader sees it where the
    // compaction ran: before the first turn that is newer than the summary.
    let summary: AgentMessage | null = null;
    const placeSummary = (): void => {
      if (!summary) return;
      this.compactionCard = renderCompactionPanel(this.messagesEl, messageText(summary));
      summary = null;
    };
    messages.forEach((message, index) => {
      if (summary && message.role === "user" && (message.timestamp ?? 0) > (summary.timestamp ?? 0)) {
        // The turns above the card are over; close the last one above it.
        this.finishTurn();
        placeSummary();
      }
      if (message.role === "user" && isSummaryMessage(message)) {
        // A compaction summary isn't a user turn: it is a non-editable card.
        this.finishTurn();
        placeSummary();
        summary = message;
        rendered += 1;
      } else if (message.role === "user" && this.renderSubagentReport(messageText(message), true)) {
        rendered += 1;
      } else if (message.role === "user") {
        this.finishTurn();
        // Hide the attachment <context> preamble so history reads like the
        // live transcript (which renders the user's text, not the prompt).
        // Vision attachments persist as image blocks — render them as thumbnails.
        const attached = this.collectAttached(message);
        this.renderUserMessage(promptDisplayText(messageText(message)), attached, index, {
          historyImages: messageImages(message),
        });
        if (index === lastPrompt) this.resumeClock(message);
        rendered += 1;
      } else if (message.role === "assistant") {
        const lastTurn = index === lastAssistant && !messages.slice(index + 1).some((next) => next.role === "user");
        this.renderAssistantMessage(message, toolResults, lastTurn, index);
        rendered += 1;
      }
    });
    for (const stopped of unreportedStoppedChildren(problems, messages)) this.updateSubagent(stopped.toolCallId, stoppedChildDetails(stopped));
    // A replayed "running" row whose child no longer runs can never settle.
    const isRunning = (childId: string) => this.host.isSubagentRunning?.(childId) ?? false;
    for (const segment of this.allSegments) segment.settleOrphanedChildren(isRunning);
    // A turn still in flight (a tab switch mid-run) keeps its activity open,
    // so the live steps that follow land in it.
    if (!streaming) this.finishTurn();
    else if (!this.activity || messages.at(-1)?.role !== "assistant") this.showWaiting(liveSnapshot);
    this.turnClock = undefined;
    placeSummary();
    if (rendered === 0) this.host.renderEmptyState();
    this.scrollToBottom();
  }

  private resumeClock(prompt: AgentMessage): void { // after a redraw mid-turn, the wait goes on from the prompt
    const sentAt = (prompt as { timestamp?: number }).timestamp;
    if (!sentAt) return;
    this.turnClock = performance.now() - Math.max(0, Date.now() - sentAt);
    this.runStartedAt = this.turnClock;
  }

  /** The turn waits for the model (a tab switch mid-run): mount the bubble its answer lands in. */
  private showWaiting(snapshot?: { text: string; reasoning: string }): void {
    this.bubble = this.newBubble();
    this.bubble.beginThinking();
    if (snapshot?.reasoning) this.bubble.appendReasoning(snapshot.reasoning);
    if (snapshot?.text) this.bubble.appendText(snapshot.text);
    this.waitingBubble = this.bubble;
  }

  private renderAssistantMessage(
    message: AgentMessage,
    toolResults: Map<string, ToolResultLite>,
    isLast: boolean,
    retryMessageId: number,
  ): void {
    if (!this.activity) this.startTurn(this.host.isStreaming?.() ?? false);
    const bubble = this.newBubble();
    bubble.bindRetryMessage(isLast ? retryMessageId : undefined);
    // Mirror the live path: every assistant turn gets its Thinking → Thought
    // status pill (mount eagerly, settle on finalize) so history replay renders
    // identically to the live stream for text-only turns too.
    bubble.beginThinking();
    const reasoning = thinkingText(message);
    if (reasoning) bubble.appendReasoning(reasoning);
    // The live order: the message's text, then its tool calls. A call after
    // text opens the next segment, below that text (U4 #1).
    this.applyAssistantMessage(bubble, message, { canRetry: isLast });
    let current = bubble;
    for (const call of toolCalls(message)) {
      current.startStep(call.id, call.name, JSON.stringify(call.arguments ?? {}));
      current = this.placeTextAfter(call.id, current) ?? current;
      this.applyApprovalRecord(call.id);
      const result = toolResults.get(call.id);
      // Pass the persisted details wrapped in the result shape endStep reads
      // (`resultObject.details`), so replay re-derives the live verdict — a
      // stopped subagent dispatch must render red here too, not green.
      if (result) {
        current.endStep(call.id, result.text, result.isError, { details: result.details });
        this.addToolResultUsage(result.details);
      }
    }
  }

  /**
   * One renderer for the settled part of an assistant turn. The live stream and
   * history replay call this with the same message, so finalize, error, and
   * usage handling cannot drift. `canRetry` is the caller's policy: history only
   * offers it on the last turn; the live path always does.
   */
  private applyAssistantMessage(
    bubble: AssistantBubble,
    message: AgentMessage,
    options: { canRetry: boolean; live?: boolean },
  ): void {
    const usage = assistantUsage(message);
    if (usage) {
      this.turnUsage ??= emptyUsage();
      addUsage(this.turnUsage, usage);
    }
    // Text after a tool call waits for that call's row; the message's actions go under its last text.
    const { lead: text, after } = textAroundToolCalls(message);
    // Copy gives the whole message, in writing order, not only the last fragment's bubble.
    const copyText = [text, ...after.values()].filter((part) => part.trim().length > 0).join("\n\n");
    this.textAfter = after.size > 0 ? { texts: after, canRetry: options.canRetry, live: options.live ?? false, copyText } : null;
    if (text) {
      void bubble.finalizeText(text, this.host.app, this.host.component, { allowRemoteImages: this.host.isWebEnabled?.() === true });
      if (!this.textAfter) this.showTurnActions(bubble, {...options, copyText});
    } else {
      bubble.finalizeWithoutText();
    }
    const errorMessage = (message as { errorMessage?: string }).errorMessage;
    if (errorMessage) {
      this.turnError = true;
      bubble.showError(errorMessage, { canRetry: options.canRetry });
    }
  }

  private showTurnActions(bubble: AssistantBubble, options: { canRetry: boolean; live?: boolean; copyText?: string }): void {
    const elapsedMs = options.live && this.runStartedAt !== null ? performance.now() - this.runStartedAt : undefined;
    bubble.showActions({ canRetry: options.canRetry, meta: formatTurnMeta({ usage: this.turnUsage, elapsedMs }), copyText: options.copyText });
  }

  /**
   * The call `id` started: the text its message wrote after it gets a bubble
   * below the call's row, so the transcript reads in the order the model wrote.
   * Returns that bubble, which takes the message's later steps.
   */
  private placeTextAfter(id: string, earlier: AssistantBubble | null = this.turnBubbles.at(-1) ?? null): AssistantBubble | null {
    const pending = this.textAfter;
    const text = pending?.texts.get(id);
    if (!pending || text === undefined) return null;
    pending.texts.delete(id);
    if (pending.texts.size === 0) this.textAfter = null;
    const bubble = this.newBubble();
    if (earlier) bubble.continues(earlier);
    void bubble.finalizeText(text, this.host.app, this.host.component, { allowRemoteImages: this.host.isWebEnabled?.() === true });
    if (!this.textAfter) this.showTurnActions(bubble, pending);
    return bubble;
  }

  /** tool_execution_start: the row goes to the live bubble; the text after the call follows it. */
  startStep(id: string, name: string, rawArgs: string): void {
    const bubble = this.ensureBubble();
    bubble.startStep(id, name, rawArgs);
    const next = this.placeTextAfter(id, bubble);
    if (next) this.bubble = next;
  }

  private renderUserMessage(
    text: string,
    attachments: ContextAttachment[],
    editIndex?: number,
    options: { forceScroll?: boolean; historyImages?: MessageImageLite[] } = {},
  ): void {
    this.turnUsage = null;
    renderUserBubble(this.messagesEl, this.host, { text, attachments, editIndex, historyImages: options.historyImages });
    this.scrollToBottom({ force: options.forceScroll });
  }

  /**
   * Render a user bubble already known to the view. A chat prompt counts as a
   * pending local render so its message_end does not draw it twice; a slash
   * command that never sends a user message must not leave a slot behind.
   */
  renderOutgoingUserMessage(
    text: string,
    attachments: ContextAttachment[],
    images?: ImageContent[],
    pendingMessageEnd = true, editIndex?: number,
  ): () => void {
    this.renderUserMessage(text, attachments, editIndex, { forceScroll: true, historyImages: images });
    return pendingMessageEnd ? this.pendingUserSlots.add() : () => {};
  }

  applyStreamDelta(event: { type: string; delta?: string }): void {
    const bubble = this.bubble;
    if (!bubble) return;
    if (event.type === "text_delta" && event.delta) bubble.appendText(event.delta);
    else if (event.type === "thinking_delta" && event.delta) bubble.appendReasoning(event.delta);
  }

  /**
   * A subagent dispatch's children cost counts in this turn's footer (U4 #8).
   * Called with the tool result's `details`, live and on replay.
   */
  addToolResultUsage(details: unknown): void {
    const usage = subagentDetailsUsage(details);
    if (!usage) return;
    this.turnUsage ??= emptyUsage();
    addUsage(this.turnUsage, usage);
  }

  finalizeBubble(message: AgentMessage, messageId?: number): void {
    const bubble = this.bubble;
    if (!bubble) return;
    this.waitingBubble = null; // this message is over: the next one gets its own bubble
    // Bind the live bubble to its transcript index so Retry on an old error
    // cannot fall back to the last prompt and send it again (CH-140-1).
    bubble.bindRetryMessage(messageId);
    this.applyAssistantMessage(bubble, message, { canRetry: true, live: true });
  }

  private newBubble(): AssistantBubble {
    const bubble = this.createBubble();
    this.mountedBubbles.add(bubble);
    this.turnBubbles.push(bubble);
    this.segmentBubbles.push(bubble);
    return bubble;
  }

  private createBubble(): AssistantBubble {
    let activity = this.activity ?? this.startTurn((this.host.isStreaming?.() ?? false));
    // The open segment already has text below it: this message's thoughts and
    // steps start the next segment, after that text.
    if (this.segmentBubbles.some((bubble) => bubble.hasText)) activity = this.openSegment();
    return new AssistantBubble(this.messagesEl, activity, {
      nextSegment: () => this.openSegment(),
      segmentWith: (id) => this.turnSegments.find((segment) => segment.hasStep(id)),
      onRetry: (messageId) => this.host.retryLast(messageId),
      onOpenExternalLink: (target) => void openRenderedExternalLink(this.host.app, target),
      onOpenNote: (path) => openVaultPath(this.host.app, path),
      onContentChange: () => this.scrollToBottom(),
    });
  }

  ensureBubble(): AssistantBubble {
    this.bubble ??= this.newBubble();
    return this.bubble;
  }

  markUserScrollIntent(): void {
    this.pin.markUserScrollIntent();
  }

  updateScrollPinning(): void {
    this.pin.update();
  }

  scrollToBottom(options: { force?: boolean } = {}): void {
    this.pin.scrollToBottom(options);
  }
}
