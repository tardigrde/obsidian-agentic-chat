import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AgentService } from "../agent/agent-service";

type ChatHistoryApi = Partial<Pick<AgentService, "getChatMessages" | "truncateChatHistory">>;

/** Full branch history for the chat window; falls back to model messages for partial test harnesses. */
export function chatMessages(service: AgentService): AgentMessage[] {
  const api = service as ChatHistoryApi;
  return typeof api.getChatMessages === "function" ? service.getChatMessages() : service.getMessages();
}

/** Rewind to before `index` in the chat window's full history. */
export function truncateChatHistory(service: AgentService, index: number): Promise<number> {
  const api = service as ChatHistoryApi;
  return typeof api.truncateChatHistory === "function"
    ? service.truncateChatHistory(index)
    : service.truncateMessages(index);
}
