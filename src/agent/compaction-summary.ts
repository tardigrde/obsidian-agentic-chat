import type { AgentMessage, StreamFn, ThinkingLevel } from "@earendil-works/pi-agent-core";
import { contentText, normalizeContext, type Usage } from "@earendil-works/pi-ai";
import { estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";
import type { AgentModel } from "../llm/models";
import { textContent } from "../tools/result";
import { isStopNoticeMessage } from "./stop-notice";
import { messageForModel } from "./subagent-reports";

/**
 * One compaction summary model call: the prompts, the transcript
 * serialization, and the stream call. Split from `compaction-runtime.ts`,
 * which plans the pass and commits the result.
 */

const SUMMARIZATION_SYSTEM_PROMPT = `You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`;

const SUMMARIZATION_PROMPT = `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work.

Use this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

const UPDATE_SUMMARIZATION_PROMPT = `The messages above are NEW conversation messages to incorporate into the existing summary provided in <previous-summary> tags.

Update the existing structured summary with new information. RULES:
- PRESERVE all existing information from the previous summary
- ADD new progress, decisions, and context from the new messages
- UPDATE the Progress section: move items from "In Progress" to "Done" when completed
- UPDATE "Next Steps" based on what was accomplished
- PRESERVE exact file paths, function names, and error messages
- If something is no longer relevant, you may remove it

Use this EXACT format:

## Goal
[Preserve existing goals, add new ones if the task expanded]

## Constraints & Preferences
- [Preserve existing, add new ones discovered]

## Progress
### Done
- [x] [Include previously done items AND newly completed items]

### In Progress
- [ ] [Current work - update based on progress]

### Blocked
- [Current blockers - remove if resolved]

## Key Decisions
- **[Decision]**: [Brief rationale] (preserve all previous, add new)

## Next Steps
1. [Update based on current state]

## Critical Context
- [Preserve important context, add new if needed]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

/** `usage`: what the summary calls billed, when a model call ran (a failed call can still bill). */
export type SummaryResult =
  | { ok: true; summary: string; usage?: Usage }
  | {
      ok: false;
      reason: "missing_api_key" | "spend_cap" | "summary_empty" | "summary_failed";
      message: string;
      usage?: Usage;
    };

/** Higher truncation threshold for tool results during compaction serialization.
 * The upstream default is 2K chars; we raise it to 8K so the summarizer sees
 * enough of large read outputs to retain useful context. */
const COMPACTION_TOOL_RESULT_MAX_CHARS = 8_000;

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "undefined";
  } catch {
    return "[unserializable]";
  }
}

function truncateForSummary(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const truncatedChars = text.length - maxChars;
  return `${text.slice(0, maxChars)}\n\n[... ${truncatedChars} more characters truncated]`;
}

/** Serialize LLM messages to plain text for summarization prompts.
 * Copied from pi-agent-core with a higher tool-result truncation budget. */
function serializeConversation(messages: readonly AgentMessage[]): string {
  const parts: string[] = [];
  for (const msg of messages) {
    // Guard stop notices are transcript-only (#283); a summary must not
    // carry them back into the model context.
    if (isStopNoticeMessage(msg)) continue;
    const part = serializeMessage(msg);
    if (part) parts.push(part);
  }
  return parts.join("\n\n");
}

function serializeMessage(msg: AgentMessage): string | undefined {
  switch (msg.role) {
    case "user": {
      const modeled = messageForModel(msg);
      return serializeUserMessage((modeled as unknown as { content: Parameters<typeof contentText>[0] }).content);
    }
    case "assistant":
      return serializeAssistantMessage((msg as unknown as { content: Parameters<typeof contentText>[0] }).content);
    case "toolResult":
      return serializeToolResultMessage((msg as unknown as { content: Parameters<typeof contentText>[0] }).content);
    default:
      return undefined;
  }
}

function serializeUserMessage(content: Parameters<typeof contentText>[0]): string | undefined {
  const text = contentText(content, "");
  return text ? `[User]: ${text}` : undefined;
}

function serializeAssistantMessage(content: Parameters<typeof contentText>[0]): string | undefined {
  const parts: string[] = [];
  const thinking = serializeAssistantThinking(content);
  if (thinking) parts.push(thinking);
  const hasText = Array.isArray(content) && content.some((b) => (b as { type?: string }).type === "text");
  if (hasText) parts.push(`[Assistant]: ${contentText(content)}`);
  const toolCalls = serializeAssistantToolCalls(content);
  if (toolCalls) parts.push(toolCalls);
  return parts.length > 0 ? parts.join("\n\n") : undefined;
}

function serializeAssistantThinking(content: Parameters<typeof contentText>[0]): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const thinkingParts: string[] = [];
  for (const block of content) {
    if ((block as { type?: string }).type === "thinking") {
      thinkingParts.push((block as { thinking: string }).thinking);
    }
  }
  return thinkingParts.length > 0 ? `[Assistant thinking]: ${thinkingParts.join("\n")}` : undefined;
}

function serializeAssistantToolCalls(content: Parameters<typeof contentText>[0]): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const toolCalls: string[] = [];
  for (const block of content) {
    if ((block as { type?: string }).type === "toolCall") {
      const tc = block as { name: string; arguments: Record<string, unknown> };
      const argsStr = Object.entries(tc.arguments)
        .map(([k, v]) => `${k}=${safeJsonStringify(v)}`)
        .join(", ");
      toolCalls.push(`${tc.name}(${argsStr})`);
    }
  }
  return toolCalls.length > 0 ? `[Assistant tool calls]: ${toolCalls.join("; ")}` : undefined;
}

function serializeToolResultMessage(content: Parameters<typeof contentText>[0]): string | undefined {
  const text = contentText(content, "");
  if (!text) return undefined;
  return `[Tool result]: ${truncateForSummary(text, COMPACTION_TOOL_RESULT_MAX_CHARS)}`;
}

/** Tokens the summarization prompt itself adds to every chunk request (A06-M7). */
export function summaryPromptOverheadTokens(customInstructions?: string, previousSummary?: string): number {
  let text = `${SUMMARIZATION_SYSTEM_PROMPT}\n${SUMMARIZATION_PROMPT}\n${UPDATE_SUMMARIZATION_PROMPT}\n<conversation>\n\n</conversation>\n\n<previous-summary>\n\n</previous-summary>\n\n`;
  if (customInstructions) text += `\nAdditional instructions: ${customInstructions}`;
  if (previousSummary) text += previousSummary;
  return estimateTextTokens(text) + 32;
}

export async function generateSummaryWithStream(
  currentMessages: AgentMessage[],
  model: AgentModel,
  streamFn: StreamFn,
  reserveTokens: number,
  apiKey: string,
  headers?: Record<string, string>,
  signal?: AbortSignal,
  customInstructions?: string,
  previousSummary?: string,
  thinkingLevel?: ThinkingLevel,
): Promise<SummaryResult> {
  const configuredMaxTokens = Math.min(
    Math.floor(0.8 * reserveTokens),
    model.maxTokens > 0 ? model.maxTokens : Number.POSITIVE_INFINITY,
  );
  let basePrompt = previousSummary ? UPDATE_SUMMARIZATION_PROMPT : SUMMARIZATION_PROMPT;
  if (customInstructions) {
    basePrompt = `${basePrompt}\n\nAdditional instructions: ${customInstructions}`;
  }
  // Summarization only wants the dialogue: the transcript also carries pi's
  // system message, which holds the full system prompt and every tool schema
  // and would duplicate the `SUMMARIZATION_SYSTEM_PROMPT` sent alongside it.
  const conversationText = serializeConversation(currentMessages);
  let promptText = `<conversation>\n${conversationText}\n</conversation>\n\n`;
  if (previousSummary) {
    promptText += `<previous-summary>\n${previousSummary}\n</previous-summary>\n\n`;
  }
  promptText += basePrompt;

  const summarizationMessages = [
    {
      role: "user" as const,
      content: [textContent(promptText)],
      timestamp: Date.now(),
    },
  ];

  // Keep input + output inside the model's window, even for a small window.
  const inputTokens = estimateTextTokens(SUMMARIZATION_SYSTEM_PROMPT) + estimateTextTokens(promptText) + 32;
  const contextWindow = (model as { contextWindow?: number }).contextWindow ?? 0;
  const windowCap = contextWindow > 0 ? Math.max(256, contextWindow - inputTokens - 128) : Number.POSITIVE_INFINITY;
  const maxTokens = Math.min(configuredMaxTokens, windowCap);
  const responseStream = await streamFn(
    model,
    // `StreamFn` takes a `TranscriptContext`, which carries the prompt as a
    // leading system message rather than a `systemPrompt` field.
    normalizeContext({ systemPrompt: SUMMARIZATION_SYSTEM_PROMPT, messages: summarizationMessages }),
    model.reasoning && thinkingLevel && thinkingLevel !== "off"
      ? { maxTokens, signal, apiKey, headers, reasoning: thinkingLevel }
      : { maxTokens, signal, apiKey, headers },
  );
  const response = await responseStream.result();
  if (response.stopReason === "aborted") {
    return {
      ok: false,
      reason: "summary_failed",
      message: `Nothing compacted. ${response.errorMessage || "Summarization aborted"}.`,
      usage: response.usage,
    };
  }
  if (response.stopReason === "error") {
    return {
      ok: false,
      reason: "summary_failed",
      message: `Nothing compacted. Summarization failed: ${response.errorMessage || "Unknown error"}.`,
      usage: response.usage,
    };
  }
  if (response.stopReason === "length") {
    return {
      ok: false,
      reason: "summary_failed",
      message: "Nothing compacted. The summary was cut off at the token limit, so the transcript was left unchanged.",
      usage: response.usage,
    };
  }

  return {
    ok: true,
    summary: response.content
      .filter((c): c is { type: "text"; text: string } => c.type === "text")
      .map((c) => c.text)
      .join("\n"),
    usage: response.usage,
  };
}
