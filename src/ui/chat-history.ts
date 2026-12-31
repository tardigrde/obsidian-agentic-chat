import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AgentService } from "../agent/agent-service";

type ChatHistoryApi = Partial<Pick<AgentService, "getChatMessages" | "getChatTranscript">>;

/** Full branch history for the chat window; falls back to model messages for partial test harnesses. */
export function chatMessages(service: AgentService): AgentMessage[] {
  const api = service as ChatHistoryApi;
  return typeof api.getChatMessages === "function" ? service.getChatMessages() : service.getMessages();
}

/** Persisted branch index for the next outgoing user message (excludes transient synthesized messages). */
export function nextUserMessageIndex(service: AgentService): number {
  const api = service as ChatHistoryApi;
  if (typeof api.getChatTranscript === "function") {
    const transcript = service.getChatTranscript();
    return transcript.branchMessageCount ?? transcript.messages?.length ?? chatMessages(service).length;
  }
  return chatMessages(service).length;
}

/** Persisted branch index for a message that just finished persisting on the active branch. */
export function messageBranchIndex(service: AgentService, message: AgentMessage): number | undefined {
  const api = service as ChatHistoryApi;
  if (typeof api.getChatTranscript === "function") {
    const transcript = service.getChatTranscript();
    const messages = transcript.messages ?? chatMessages(service);
    const index = messages.slice(0, transcript.branchMessageCount ?? messages.length).lastIndexOf(message);
    return index >= 0 ? index : undefined;
  }
  const index = chatMessages(service).lastIndexOf(message);
  return index >= 0 ? index : undefined;
}

