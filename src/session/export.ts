import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { isSummaryMessage } from "../agent/compaction";
import { collectToolResults, messageText, toolCalls } from "../agent/message-content";
import { type SessionInfo } from "./session-manager";
import { stripPromptPreamble } from "./session-title";

/** Default vault folder exported conversations are written into. */
export const EXPORT_FOLDER = "Agentic Chat Exports";

/**
 * Render a session transcript as a portable Markdown note: YAML frontmatter, then
 * one `## You` / `## Assistant` section per turn (tool calls listed compactly).
 * Pure — the caller handles vault IO.
 */
export function sessionToMarkdown(messages: AgentMessage[], info: SessionInfo | undefined): string {
  const title = info?.name?.trim() || "Agentic chat conversation";
  const heading = stripControls(title).replace(/\s+/g, " ").trim() || "Agentic chat conversation";
  const lines: string[] = ["---", `title: ${yamlString(title)}`];
  if (info?.createdAt) lines.push(`created: ${info.createdAt}`);
  if (info?.updatedAt) lines.push(`updated: ${info.updatedAt}`);
  lines.push("source: agentic-chat", "---", "", `# ${heading}`, "");

  const toolResults = collectToolResults(messages);
  for (const message of messages) {
    lines.push(...renderMessage(message, toolResults));
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

type ToolResultLookup = ReturnType<typeof collectToolResults>;

function renderMessage(message: AgentMessage, toolResults: ToolResultLookup): string[] {
  if (message.role === "user") return renderUserMessage(message);
  if (message.role === "assistant") return renderAssistantMessage(message, toolResults);
  return [];
}

function renderUserMessage(message: AgentMessage): string[] {
  if (isSummaryMessage(message)) {
    const summary = messageText(message).trim();
    return summary ? ["## Summary of earlier conversation", "", summary, ""] : [];
  }
  // Same strip as the chat, so exports read like the transcript.
  const text = stripPromptPreamble(messageText(message)).trim();
  return text ? ["## You", "", text, ""] : [];
}

function renderAssistantMessage(message: AgentMessage, toolResults: ToolResultLookup): string[] {
  const calls = toolCalls(message);
  const text = messageText(message).trim();
  const rawError = (message as { errorMessage?: unknown }).errorMessage;
  const error = typeof rawError === "string" ? rawError.trim() : "";
  const failed = error !== "" || (message as { stopReason?: unknown }).stopReason === "error";
  if (calls.length === 0 && !text && !error && !failed) return [];
  const lines: string[] = [failed ? "## Assistant (error)" : "## Assistant", ""];
  for (const call of calls) {
    const errored = failed || toolResults.get(call.id)?.isError ? " (error)" : "";
    lines.push(`- \`${call.name}\`${errored}`);
  }
  if (calls.length > 0) lines.push("");
  if (text) lines.push(text, "");
  if (error) lines.push(`Error: ${error}`, "");
  else if (failed && !text && calls.length === 0) lines.push("The reply failed before any content.", "");
  return lines;
}

/** Filename for an exported session: sanitized title + a UTC timestamp, `.md`. */
export function exportFileName(info: SessionInfo | undefined, now: number): string {
  const stamp = new Date(now).toISOString().slice(0, 19).replace("T", " ").replaceAll(":", "-");
  const suffix = ` ${stamp}.md`;
  const maxBaseBytes = 255 - new TextEncoder().encode(suffix).length;
  const base = sanitizeFileName(info?.name?.trim() || "Agentic chat conversation", maxBaseBytes);
  return `${base}${suffix}`;
}

/** Whether a transcript has any user/assistant turns worth exporting. */
export function hasExportableTurns(messages: AgentMessage[]): boolean {
  return messages.some((message) => message.role === "user" || message.role === "assistant");
}

function yamlString(value: string): string {
  const escaped = value
    .replaceAll("\\", String.raw`\\`)
    .replaceAll('"', String.raw`\"`)
    .replaceAll("\r", String.raw`\r`)
    .replaceAll("\n", String.raw`\n`)
    .replaceAll("\t", String.raw`\t`);
  return `"${escapeControls(escaped)}"`;
}

function isControlCode(code: number): boolean {
  return (code >= 0 && code < 0x20) || code === 0x7f;
}

function stripControls(text: string): string {
  let out = "";
  for (let index = 0; index < text.length; index += 1) {
    out += isControlCode(text.charCodeAt(index)) ? " " : text[index];
  }
  return out;
}

function escapeControls(text: string): string {
  let out = "";
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    out += isControlCode(code) ? `\\u${code.toString(16).padStart(4, "0")}` : text[index];
  }
  return out;
}

function sanitizeFileName(name: string, maxBytes: number): string {
  const cleaned = stripControls(name)
    .replace(/[\\/:*?"<>|#^[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const limited = truncateToBytes(cleaned || "Conversation", maxBytes).trim();
  return limited || truncateToBytes("Conversation", maxBytes);
}

function truncateToBytes(text: string, maxBytes: number): string {
  let out = "";
  let bytes = 0;
  const encoder = new TextEncoder();
  for (const char of text) {
    const size = encoder.encode(char).length;
    if (bytes + size > maxBytes) break;
    out += char;
    bytes += size;
  }
  return out;
}
