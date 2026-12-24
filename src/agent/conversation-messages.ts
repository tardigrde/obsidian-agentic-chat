import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ImageContent, UserMessage } from "@earendil-works/pi-ai";

/**
 * pi 1.0.0 made the system prompt part of the agent transcript: `Agent` seeds a
 * leading `system` message from `initialState.systemPrompt` and folds tool
 * declarations into it, and `agent.state.messages` now includes it.
 *
 * The plugin's own concept of a conversation is narrower — user prompts,
 * assistant turns, and tool results. The pi-owned system message is runtime
 * context: it embeds the full system prompt and every tool schema, and `Agent`
 * only seeds a fresh one when the transcript does not already start with a
 * system message. A persisted leading system message would therefore pin a
 * stale prompt on reload; persisted tool-change messages would also bloat the
 * JSONL and replay stale declarations.
 *
 * So the system message is kept as in-memory agent state and excluded from the
 * plugin's conversation transcript.
 *
 * This filter is load-bearing on more than persistence: pi-ai's
 * `estimateMessageTokens` prices a `system` message (the 0.85.1 harness priced
 * it at zero), and the context readout counts the system prompt and tool schemas
 * separately, so a system-bearing transcript would double-count them.
 * Every caller that estimates or persists must go through here.
 *
 * Uses `filter` so message object identity survives; the session recorder's
 * `WeakSet` de-dupe keys on it.
 */
export function conversationMessages(messages: readonly AgentMessage[]): AgentMessage[] {
  return messages.filter((message) => message.role !== "system");
}

/** A user message built like the chat sends one: text first, attachments after it. */
export function createUserMessage(text: string, images?: ImageContent[]): UserMessage {
  const content: UserMessage["content"] = [{ type: "text", text }];
  if (images) content.push(...images);
  return { role: "user", content, timestamp: Date.now() };
}

/** A user message sent while a turn runs. The mark stays in the saved chat: the user had not read the end of the reply before it. */
export type MidTurnMessage = UserMessage & { midTurn: true };

export function createMidTurnMessage(text: string, images?: ImageContent[]): MidTurnMessage {
  return { ...createUserMessage(text, images), midTurn: true };
}
