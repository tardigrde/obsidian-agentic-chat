import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ImageContent } from "@earendil-works/pi-ai";
import { failedLastTurnIndex, isRetryTarget, lastUserTurn } from "../agent/message-content";
import { promptDisplayText } from "./prompt-display";
import { errorMessage } from "../utils/errors";
import type { AgentService } from "../agent/agent-service";
import type { ChatTab } from "./chat-tabs";
import type { ChatTabWorkingState } from "./chat-tab-state";
import { attachmentsNamedIn, type ContextAttachment } from "./context-attachments";
import { chatMessages, nextUserMessageIndex } from "./chat-history";

interface RetryTurnDeps {
  activeTab(): ChatTab;
  state(): ChatTabWorkingState;
  statusEl(): HTMLElement;
  clearEmptyState(): void;
  scrollToBottom(options?: { force?: boolean }): void;
  isLiveTab(tab: ChatTab): boolean;
  renderOutgoingUserMessage(text: string, attachments: ContextAttachment[], images?: ImageContent[], editIndex?: number): (() => void) | void;
  showServiceError(): void;
  renderErrorMessage(message: string): void;
  renderTranscript(messages: AgentMessage[]): void;
}

/** Re-run the last user turn (or the bound failed turn for `messageId`). */
export async function retryLastTurn(deps: RetryTurnDeps, isPreparing: () => boolean, messageId?: number): Promise<void> {
  const tab = deps.activeTab();
  const service = tab.service;
  const state = deps.state();
  if (service.isStreaming() || service.isTurnInFlight?.() || isPreparing()) {
    deps.statusEl().setText("Wait for the current turn to finish before asking again.");
    return;
  }
  const sessionToken = service.getSessionToken();
  const messages = chatMessages(service);
  const failedIndex = failedLastTurnIndex(messages);
  if (messageId !== undefined && !isRetryTarget(messages, messageId)) {
    // An older answer: re-sending the newest prompt from it would duplicate that turn (CH-140-1).
    deps.statusEl().setText("This answer is not the last one. Edit its prompt to send it again.");
    return;
  }
  const lastTurn = lastUserTurn(messages);
  const prompt = state.lastSentPrompt ?? lastTurn?.text;
  if (!prompt) return;
  const images = lastTurn?.text === prompt ? lastTurn.images : [];
  const display = state.lastSentDisplay ?? promptDisplayText(prompt);
  // The transcript names the failed turn. The last sent prompt may be another one: a steer or a command came after it.
  if (failedIndex !== undefined && lastTurn) {
    await retryFailedTurn(deps, tab, service, messages, failedIndex, sessionToken);
    return;
  }
  deps.clearEmptyState();
  deps.scrollToBottom({ force: true });
  await service.sendPrompt(prompt, images, sessionToken, (waitingReports = 0) => {
    // The re-sent prompt still names its notes: label them as the sent message and a reload do.
    if (deps.isLiveTab(tab)) deps.renderOutgoingUserMessage(display, attachmentsNamedIn(prompt), images, nextUserMessageIndex(service) + waitingReports);
  });
  if (deps.isLiveTab(tab)) deps.showServiceError();
}

/** Replace the failed turn: drop only its trailing failed reply, then continue from the kept turn. */
async function retryFailedTurn(
  deps: RetryTurnDeps,
  tab: ChatTab,
  service: AgentService,
  messages: ReturnType<AgentService["getMessages"]>,
  failedIndex: number,
  sessionToken: number,
): Promise<void> {
  // Removing the failed reply cannot be undone: check first that the turn can run.
  const blocked = service.promptBlockReason();
  if (blocked) {
    deps.renderErrorMessage(blocked);
    return;
  }
  deps.clearEmptyState();
  let token = sessionToken;
  if (failedIndex < messages.length) {
    const rewound = await rewindFailedTurn(deps, tab, service, failedIndex, sessionToken);
    if (rewound === null) return;
    token = rewound;
  }
  await service.continueTurn(token);
  if (!deps.isLiveTab(tab)) return;
  deps.showServiceError();
}

async function rewindFailedTurn(
  deps: RetryTurnDeps,
  tab: ChatTab,
  service: AgentService,
  failedIndex: number,
  expectedToken: number,
): Promise<number | null> {
  try {
    const nextToken = await service.truncateMessages(failedIndex, expectedToken);
    if (service.getSessionToken() !== nextToken) {
      service.reportSessionChanged();
      if (deps.isLiveTab(tab)) deps.showServiceError();
      return null;
    }
    if (deps.isLiveTab(tab)) deps.renderTranscript(service.getMessages());
    return nextToken;
  } catch (error) {
    if (deps.isLiveTab(tab)) deps.renderErrorMessage(errorMessage(error));
    return null;
  }
}
