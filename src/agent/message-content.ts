import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ImageContent, Usage } from "@earendil-works/pi-ai";
import { isSummaryMessage } from "./compaction";
import { parseSubagentReport } from "./subagent-reports";
import { isHealedResult } from "../session/dangling-tool-calls";

/** A flattened tool result, keyed elsewhere by its tool-call id. */
export interface ToolResultLite {
  text: string;
  isError: boolean;
  /**
   * Structured details persisted on the `toolResult` message (e.g. the subagent
   * child statuses). History replay needs them to re-derive a stopped dispatch's
   * red rendering, which the plain text/isError pair cannot express.
   */
  details?: unknown;
}

/** Index every `toolResult` message by its originating tool-call id. */
/** The results of the reply at `reply`: they come before the next one. Some providers number every reply's calls alike. */
export function resultsOfReply(messages: readonly AgentMessage[], reply: number): Map<string, ToolResultLite> {
  const next = messages.findIndex((message, index) => index > reply && message.role === "assistant");
  return collectToolResults(messages.slice(reply + 1, next < 0 ? undefined : next));
}

export function collectToolResults(messages: AgentMessage[]): Map<string, ToolResultLite> {
  const map = new Map<string, ToolResultLite>();
  for (const message of messages) {
    // A result made on load never replaces a real one: the chat history holds it last.
    if (message.role === "toolResult" && !(map.has(message.toolCallId) && isHealedResult(message))) {
      map.set(message.toolCallId, {
        text: toolResultText(message),
        isError: message.isError,
        details: (message as { details?: unknown }).details,
      });
    }
  }
  return map;
}

function contentBlocks(message: AgentMessage): Array<Record<string, unknown>> {
  const content = (message as { content?: unknown }).content;
  return Array.isArray(content) ? (content as Array<Record<string, unknown>>) : [];
}

/** Concatenated visible text of a message (string content or `text` blocks). */
export function messageText(message: AgentMessage): string {
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  return contentBlocks(message)
    .filter((block) => block.type === "text")
    .map((block) => stringFromPrimitive(block.text))
    .join("");
}

/**
 * An assistant message's text split around its tool calls: the text before the
 * first call, and the text after each call (keyed by that call's id). With no
 * text after a call, `lead` is the whole text, as `messageText` gives it.
 */
export function textAroundToolCalls(message: AgentMessage): { lead: string; after: Map<string, string> } {
  const after = new Map<string, string>();
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return { lead: content, after };
  let lead = "";
  let lastCall: string | null = null;
  for (const block of contentBlocks(message)) {
    if (block.type === "toolCall") lastCall = stringFromPrimitive(block.id);
    else if (block.type !== "text") continue;
    else if (lastCall === null) lead += stringFromPrimitive(block.text);
    else after.set(lastCall, (after.get(lastCall) ?? "") + stringFromPrimitive(block.text));
  }
  for (const [id, text] of after) if (!text.trim()) after.delete(id);
  return { lead, after };
}

/** Concatenated reasoning/thinking text of an assistant message. */
export function thinkingText(message: AgentMessage): string {
  return contentBlocks(message)
    .filter((block) => block.type === "thinking")
    .map((block) => stringFromPrimitive(block.thinking))
    .join("");
}

export interface ToolCallLite {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

/** Tool-call blocks contained in an assistant message. */
export function toolCalls(message: AgentMessage): ToolCallLite[] {
  return contentBlocks(message)
    .filter((block) => block.type === "toolCall")
    .map((block) => ({
      id: stringFromPrimitive(block.id),
      name: stringFromPrimitive(block.name),
      arguments: (block.arguments as Record<string, unknown>) ?? {},
    }));
}

/** Flatten a tool result's content into plain text. */
export function toolResultText(result: unknown): string {
  const content = (result as { content?: unknown })?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => (block as { type?: unknown }).type === "text")
    .map((block) => stringFromPrimitive((block as { text?: unknown }).text))
    .join("\n");
}

/** A persisted image block on a user message (vision attachment, base64 data). */
export interface MessageImageLite {
  data: string;
  mimeType: string;
  /** The vault path it was attached from, so a redraw can name it. Never sent to a provider. */
  path?: string;
}

/** Image blocks contained in a message (user vision attachments). */
export function messageImages(message: AgentMessage): MessageImageLite[] {
  const images: MessageImageLite[] = [];
  for (const block of contentBlocks(message)) {
    if (block.type !== "image") continue;
    const data = block.data;
    if (typeof data !== "string" || !data) continue;
    const mimeType = typeof block.mimeType === "string" && block.mimeType ? block.mimeType : "image/png";
    images.push({ data, mimeType, ...imagePath(block) });
  }
  return images;
}

function imagePath(block: object): { path?: string } {
  const path = (block as { path?: unknown }).path;
  return typeof path === "string" && path ? { path } : {};
}

function stringFromPrimitive(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return value.toString();
  return "";
}

/** A message's usage, but only when it recorded real token counts. */
export function assistantUsage(message: AgentMessage): Usage | undefined {
  const usage = (message as { usage?: Usage }).usage;
  return usage && usage.totalTokens > 0 ? usage : undefined;
}

/** A user turn replayed by "retry": its raw prompt plus any image blocks. */
export interface LastUserTurn {
  text: string;
  images: ImageContent[];
}

/**
 * Most recent non-empty user turn, used to power "retry". Returns undefined when
 * no user turn exists. Note this is the raw prompt as sent (it may include an
 * attachment `<context>` preamble); callers that re-send get an identical turn.
 *
 * Image blocks are copied so a retry cannot mutate the transcript's original
 * turn when the provider or caller handles the returned array.
 */
export function lastUserTurn(messages: AgentMessage[]): LastUserTurn | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role !== "user") continue;
    // Ask again re-runs the last real user prompt: a subagent report and a
    // compaction summary are user-role messages, but not something the user sent.
    if (isSummaryMessage(message)) continue;
    const text = messageText(message);
    if (!text.trim() || parseSubagentReport(text)) continue;
    const images: ImageContent[] = contentBlocks(message)
      .filter((block) => block.type === "image")
      .map((block) => ({
        type: "image" as const,
        data: stringFromPrimitive(block.data),
        mimeType: stringFromPrimitive(block.mimeType),
        ...imagePath(block),
      }))
      .filter((image) => image.data !== "" && image.mimeType !== "");
    return { text, images };
  }
  return undefined;
}

/**
 * Index to truncate the transcript at before retrying a turn that did not
 * finish. For a trailing failed assistant run (`stopReason` is `error` or
 * `aborted`) this is the first message of that run. When the transcript instead
 * ends with the last user turn's tool results and no assistant reply, it is
 * `messages.length`: keep everything and continue from the tools. Returns
 * undefined for a successful turn or a bare user turn.
 */
/** The assistant call that owns a stopped trailing tool batch, if any. */
function trailingToolBatchOwner(messages: AgentMessage[]): number | undefined {
  let index = messages.length - 1;
  while (index >= 0 && messages[index].role === "toolResult") index--;
  if (index < 0) return undefined;
  const owner = messages[index];
  if (owner.role !== "assistant" || (owner as { stopReason?: unknown }).stopReason !== "toolUse") return undefined;
  return index;
}

/**
 * Whether `messageId` names a reply of the last turn, so its Ask again re-runs
 * that turn: any segment of a failed or stopped turn (its lead tool call too, or
 * the owner of a stopped tool batch), or of a successful one (RW-11). A reply of
 * an older turn is never a target: it would re-send the newest prompt (CH-140-1).
 */
export function isRetryTarget(messages: AgentMessage[], messageId: number): boolean {
  return messages[messageId]?.role === "assistant" && messageId > lastUserIndex(messages);
}

function lastUserIndex(messages: AgentMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index--) if (messages[index].role === "user") return index;
  return -1;
}

export function failedLastTurnIndex(messages: AgentMessage[]): number | undefined {
  let index = messages.length - 1;
  while (index >= 0 && messages[index].role === "assistant") {
    const stopReason = (messages[index] as { stopReason?: unknown }).stopReason;
    if (stopReason !== "error" && stopReason !== "aborted") return undefined;
    index--;
  }
  if (index < 0) return undefined;
  if (index !== messages.length - 1) {
    const previous = messages[index].role;
    if (previous !== "user" && previous !== "toolResult") return undefined;
    return index + 1;
  }
  // No trailing assistant reply: a stopped tool batch leaves its results last.
  return trailingToolBatchOwner(messages) === undefined ? undefined : messages.length;
}
