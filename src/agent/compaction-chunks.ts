import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { estimateContextUsage } from "./compaction";
import { textContent } from "../tools/result";
import { summaryPromptOverheadTokens } from "./compaction-summary";

/** Tokens kept aside from the summary prompt + model output when chunking (A06-M7). */
const COMPACTION_RESERVE_TOKENS = 16_384;
const BASE_PROMPT_MARGIN_TOKENS = 8_000;

/** Input tokens available for one conversation chunk, after prompt and prior summary. */
export function summaryInputBudget(
  contextWindow: number,
  customInstructions?: string,
  previousSummary?: string,
): number {
  return Math.max(
    4_000,
    contextWindow - COMPACTION_RESERVE_TOKENS - BASE_PROMPT_MARGIN_TOKENS -
      summaryPromptOverheadTokens(customInstructions, previousSummary),
  );
}

/** Keep a growing previous summary within a bounded share of the window. */
export function capSummaryForWindow(summary: string, contextWindow: number): string {
  const maxTokens = Math.max(1, Math.floor(contextWindow * 0.1));
  const maxChars = Math.floor(maxTokens * 3.5) - 8;
  if (summary.length <= maxChars) return summary;
  const head = summary.slice(0, Math.max(1, Math.floor(maxChars * 0.7)));
  const tail = summary.slice(-Math.max(1, Math.floor(maxChars * 0.25)));
  return `${head}\n…\n${tail}`;
}

/**
 * Take the next chunk that fits `maxTokens` from the front of `queue`. A single
 * message larger than the budget is split into summary-sized pieces so every
 * request stays inside the model window.
 */
export function nextSummaryChunk(queue: AgentMessage[], maxTokens: number): AgentMessage[] {
  const chunk: AgentMessage[] = [];
  let tokens = 0;
  while (queue.length > 0) {
    let next = queue[0];
    let nextTokens = estimateContextUsage([next]);
    if (nextTokens > maxTokens) {
      const parts = splitSummaryMessage(next, maxTokens);
      queue.shift();
      queue.unshift(...parts);
      next = queue[0];
      nextTokens = estimateContextUsage([next]);
    }
    if (chunk.length > 0 && tokens + nextTokens > maxTokens) break;
    queue.shift();
    chunk.push(next);
    tokens += nextTokens;
    if (tokens >= maxTokens) break;
  }
  return chunk;
}

function splitSummaryMessage(message: AgentMessage, maxTokens: number): AgentMessage[] {
  if (estimateContextUsage([message]) <= maxTokens) return [message];
  const content = (message as { content?: unknown }).content;
  let text = typeof content === "string" ? content : "";
  if (Array.isArray(content)) text = content.map(blockText).filter(Boolean).join("\n");
  const maxChars = Math.max(1, Math.floor(maxTokens * 3.5) - 16);
  const pieces: AgentMessage[] = [];
  let offset = 0;
  while (offset < text.length) {
    let end = Math.min(text.length, offset + maxChars);
    let piece = slicedMessage(message, text.slice(offset, end));
    while (estimateContextUsage([piece]) > maxTokens && end - offset > 1) {
      end = offset + Math.max(1, Math.floor((end - offset) / 2));
      piece = slicedMessage(message, text.slice(offset, end));
    }
    pieces.push(piece);
    offset = Math.max(offset + 1, end);
  }
  return pieces.length > 0 ? pieces : [slicedMessage(message, "")];
}

function slicedMessage(message: AgentMessage, text: string): AgentMessage {
  return { ...message, content: [textContent(text)] };
}

function blockText(block: unknown): string {
  if (typeof block !== "object" || block === null) return "";
  const value = block as { type?: unknown; text?: unknown; thinking?: unknown; name?: unknown; arguments?: unknown };
  if (value.type === "text") return textField(value.text);
  if (value.type === "thinking") return textField(value.thinking);
  if (value.type === "toolCall") return `${textField(value.name)}(${JSON.stringify(value.arguments ?? {})})`;
  if (value.type === "image") return "[image]";
  return "";
}

function textField(value: unknown): string {
  return typeof value === "string" ? value : "";
}
