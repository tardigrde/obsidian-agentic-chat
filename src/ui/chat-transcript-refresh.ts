import type { AgentService } from "../agent/agent-service";
import type { ChatTab } from "./chat-tabs";
import type { TranscriptView } from "./transcript-view";
import { renderChatTranscriptHistory } from "./chat-transcript-renderer";

export interface ChatTranscriptView {
  readonly closed: boolean;
  readonly transcript: TranscriptView;
  readonly messagesEl: HTMLElement;
  readonly activeTab: ChatTab;
  readonly service: AgentService;
  readonly transcriptRevisionSeen: WeakMap<ChatTab, number>;
  mountPendingAsk(): void;
}

export function renderChatTranscript(view: ChatTranscriptView): void {
  if (!view.transcript) return;
  const transcript = view.service.getChatTranscript();
  view.transcriptRevisionSeen.set(view.activeTab, view.service.getTranscriptRevision());
  renderChatTranscriptHistory(view.transcript, transcript, view.service.approvalRecords(), view.service.agentProblems());
  view.transcript.scrollToBottom();
  view.mountPendingAsk();
}

/** Redraw once when an automatic compaction saved a card/result (live). */
export function refreshTranscriptOnCompactionRecord(view: ChatTranscriptView): void {
  if (view.closed || !view.transcript || !view.messagesEl) return;
  const tab = view.activeTab;
  if (!tab) return;
  const revision = view.service.getTranscriptRevision();
  if (view.transcriptRevisionSeen.get(tab) === revision) return;
  if (view.service.isStreaming()) return;
  renderChatTranscript(view);
}
