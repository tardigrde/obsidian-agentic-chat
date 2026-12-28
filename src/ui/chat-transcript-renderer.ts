import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Usage } from "@earendil-works/pi-ai";
import type { App, Component } from "obsidian";
import { lastIndex } from "../utils/last-index";
import type { ActivityLine, ApprovalRecord } from "./activity-line";
import type { AssistantBubble } from "./assistant-bubble";
import type { ContextAttachment } from "./context-attachments";
import type { ChatTranscript } from "../session/chat-transcript";
import {
  collectToolResults,
  messageImages,
  messageText,
  type MessageImageLite,
  type ToolResultLite,
} from "../agent/message-content";
import { stripContextPreamble } from "../agent/prompt-context";
import { isSubagentReportMessage, parseSubagentReport, reportChildDetails, reportText } from "../agent/subagent-reports";
import { isSummaryMessage } from "../agent/compaction";
import { stoppedChildDetails, unreportedStoppedChildren, type AgentProblem } from "../agent/agent-problems";
import { promptDisplayText } from "./prompt-display";
import { addCompactionResult, renderCompactionNoticePanel, renderCompactionPanel } from "./info-panel-renderer";
import type { PendingUserSlots } from "./pending-user-slots";
import type { ScrollPin } from "./scroll-pinning";
import { holdEditMark } from "./user-message";

interface TranscriptHistoryHost {
  readonly app: App;
  readonly component: Component;
  renderEmptyState(): void;
  isStreaming?(): boolean;
  isWebEnabled?(): boolean;
  isSubagentRunning?(childId: string): boolean;
  subagentReports?(): AgentMessage[];
}

export interface TranscriptHistoryView {
  readonly host: TranscriptHistoryHost;
  readonly messagesEl: HTMLElement;
  readonly pin: ScrollPin;
  readonly pendingUserSlots: PendingUserSlots;
  readonly reportSources: Set<string>;
  readonly allSegments: Set<ActivityLine>;
  approvalOutcomes: Map<string, ApprovalRecord>;
  segmentBubbles: AssistantBubble[];
  turnBubbles: AssistantBubble[];
  turnUsage: Usage | null;
  turnClock: number | undefined;
  bubble: AssistantBubble | null;
  readonly activity: ActivityLine | null;
  compactionCard: HTMLElement | null;
  lastCompactionCard: HTMLElement | null;
  resetSegments(): void;
  finishTurn(): void;
  collectAttached(message: AgentMessage): string[];
  renderUserMessage(
    text: string,
    attachments: ContextAttachment[],
    editIndex?: number,
    options?: { forceScroll?: boolean; historyImages?: MessageImageLite[]; editText?: string },
  ): void;
  renderAssistantMessage(
    message: AgentMessage,
    toolResults: Map<string, ToolResultLite>,
    isLast: boolean,
    retryMessageId: number,
  ): void;
  resumeClock(message: AgentMessage): void;
  renderSubagentReport(text: string, settleRow: boolean): boolean;
  updateSubagent(toolCallId: string, details: unknown): void;
  showWaiting(snapshot?: { text: string; reasoning: string }): void;
}

interface CompactionCardTarget {
  readonly messagesEl: HTMLElement;
  readonly compactionCard: HTMLElement | null;
  readonly lastCompactionCard: HTMLElement | null;
  scrollToBottom(options?: { force?: boolean }): void;
}

export function showCompactionResult(view: CompactionCardTarget, result: string): boolean {
  const card = view.compactionCard;
  if (!card?.isConnected) return false;
  addCompactionResult(card, result);
  view.messagesEl.appendChild(card);
  view.scrollToBottom({ force: true });
  return true;
}

export function placeLastCompactionCardAtEnd(view: CompactionCardTarget): boolean {
  const card = view.lastCompactionCard;
  if (!card?.isConnected) return false;
  view.messagesEl.appendChild(card);
  view.scrollToBottom({ force: true });
  return true;
}

interface RenderContext {
  messages: AgentMessage[];
  toolResults: Map<string, ToolResultLite>;
  lastPrompt: number;
  lastAssistant: number;
}

function renderCutLine(view: TranscriptHistoryView): void {
  view.finishTurn();
  const cut = view.messagesEl.createDiv({
    cls: "agentic-chat-context-cut",
    text: "Earlier turns are summarized for the model",
  });
  cut.setAttribute("role", "separator");
}

function renderUserHistoryMessage(view: TranscriptHistoryView, message: AgentMessage, index: number, context: RenderContext): void {
  if (isSummaryMessage(message)) return;
  if (view.renderSubagentReport(messageText(message), true)) return;
  view.finishTurn();
  const rawPrompt = messageText(message);
  view.renderUserMessage(promptDisplayText(rawPrompt), view.collectAttached(message), index, {
    historyImages: messageImages(message),
    editText: stripContextPreamble(rawPrompt),
  });
  if (index === context.lastPrompt) view.resumeClock(message);
}

function renderAssistantHistoryMessage(view: TranscriptHistoryView, message: AgentMessage, index: number, context: RenderContext): void {
  const lastTurn =
    index === context.lastAssistant &&
    !context.messages.slice(index + 1).some((next) => next.role === "user");
  view.renderAssistantMessage(message, context.toolResults, lastTurn, index);
}

function renderHistoryItem(view: TranscriptHistoryView, item: ChatTranscript["items"][number], context: RenderContext): void {
  if (item.kind === "message") {
    if (item.message.role === "user") renderUserHistoryMessage(view, item.message, item.index, context);
    else if (item.message.role === "assistant") renderAssistantHistoryMessage(view, item.message, item.index, context);
    return;
  }
  view.finishTurn();
  if (item.kind === "notice") {
    view.lastCompactionCard = renderCompactionNoticePanel(view.messagesEl, item.text);
    return;
  }
  const card = renderCompactionPanel(view.messagesEl, item.summary, {
    app: view.host.app,
    component: view.host.component,
    allowRemoteImages: view.host.isWebEnabled?.() === true,
    result: item.result,
  });
  view.compactionCard = card;
  view.lastCompactionCard = card;
}

function resetHistoryView(view: TranscriptHistoryView, approvals?: ReadonlyMap<string, ApprovalRecord>): void {
  if (approvals) view.approvalOutcomes = new Map(approvals);
  view.pin.reset();
  view.resetSegments();
  view.pendingUserSlots.clear();
  view.segmentBubbles = [];
  view.turnBubbles = [];
  view.messagesEl.empty();
  view.reportSources.clear();
  view.turnUsage = null;
  view.compactionCard = null;
  view.lastCompactionCard = null;
}

function finishHistoryRender(
  view: TranscriptHistoryView,
  messages: AgentMessage[],
  problems: readonly AgentProblem[],
  streaming: boolean,
  liveSnapshot: { text: string; reasoning: string } | undefined,
): void {
  for (const stopped of unreportedStoppedChildren(problems, messages)) view.updateSubagent(stopped.toolCallId, stoppedChildDetails(stopped));
  // A report still on its way to the transcript already says how its child ended.
  for (const message of view.host.subagentReports?.() ?? []) {
    const report = parseSubagentReport(messageText(message));
    if (report) view.updateSubagent(report.toolCallId, reportChildDetails(report, reportText(report)));
  }
  const isRunning = (childId: string) => view.host.isSubagentRunning?.(childId) ?? false;
  for (const segment of view.allSegments) segment.settleOrphanedChildren(isRunning);
  if (!streaming) view.finishTurn();
  else if (!view.activity || messages.at(-1)?.role !== "assistant") view.showWaiting(liveSnapshot);
  view.turnClock = undefined;
}

/**
 * The prompt that started the newest turn, or -1. A message the turn took on the
 * way follows a tool result and was sent before it: it started none. One sent
 * later follows a turn that ended on its tool call.
 */
function turnPromptIndex(messages: readonly AgentMessage[]): number {
  const sentAt = (message: AgentMessage): number => (message as { timestamp?: number }).timestamp ?? 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role !== "user" || isSubagentReportMessage(messages[index])) continue;
    let before = index - 1;
    while (messages[before]?.role === "user") before -= 1;
    const result = messages[before];
    if (result?.role !== "toolResult" || sentAt(messages[index]) > sentAt(result)) return index;
  }
  return -1;
}

/**
 * Rebuild the pane from the full chat history: every branch message, the
 * committed compaction cards where they ran, the saved skipped/stopped cards,
 * and the cut line where the model's context now starts.
 */
export function renderChatTranscriptHistory(
  view: TranscriptHistoryView,
  transcript: ChatTranscript,
  approvals?: ReadonlyMap<string, ApprovalRecord>,
  problems: readonly AgentProblem[] = [],
): void {
  const messages = transcript.messages;
  const streaming = view.host.isStreaming?.() ?? false;
  const restoreEditMark = holdEditMark(view.messagesEl);
  // Read the text in flight before the reset destroys its bubble.
  const liveSnapshot = streaming ? view.bubble?.liveSnapshot() : undefined;
  resetHistoryView(view, approvals);
  const context: RenderContext = {
    messages,
    toolResults: collectToolResults(messages),
    lastPrompt: streaming ? turnPromptIndex(messages) : -1,
    lastAssistant: lastIndex(messages, (message) => message.role === "assistant"),
  };
  let cutRendered = false;
  for (const item of transcript.items) {
    if (item.kind === "message" && !cutRendered && transcript.contextStartIndex === item.index) {
      cutRendered = true;
      renderCutLine(view);
    }
    renderHistoryItem(view, item, context);
  }
  if (!cutRendered && transcript.contextStartIndex !== undefined) renderCutLine(view);
  finishHistoryRender(view, messages, problems, streaming, liveSnapshot);
  if (transcript.items.length === 0) view.host.renderEmptyState();
  restoreEditMark();
}
