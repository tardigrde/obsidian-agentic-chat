import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { isSummaryMessage } from "../agent/compaction";
import { collectToolResults, messageText, toolCalls } from "../agent/message-content";
import { parseSubagentReport, reportText, type ParsedSubagentReport } from "../agent/subagent-reports";
import { type SessionInfo } from "./session-manager";
import { stripPromptPreamble } from "./session-title";

/** Default vault folder exported conversations are written into. */
export const EXPORT_FOLDER = "Agentic Chat Exports";

/** Notes at the end of a report that only tell the model what to do. */
const MODEL_NOTES =
  /(?:\n\n\[(?:To follow up with this subagent, call subagent with \{action: "continue", id: "[^"]*", task\}|This subagent read more files than are listed: only the first \d+ are cited as sources)\.\])+$/u;
const STORED_ONLY = "This long report is stored in full.";
const REPORT_STATUS: Readonly<Record<string, string>> = { error: " (failed)", aborted: " (stopped)" };

/**
 * Render a session transcript as a portable Markdown note: YAML frontmatter, then
 * one `## You` / `## Assistant` section per turn (tool calls listed compactly).
 * Subagent reports get their own sections; `artifactText` supplies long report
 * bodies by artifact id. Pure — the caller handles vault IO.
 */
export function sessionToMarkdown(
  messages: AgentMessage[],
  info: SessionInfo | undefined,
  artifactText: ReadonlyMap<string, string> = new Map(),
): string {
  const title = info?.name?.trim() || "Agentic chat conversation";
  const heading = stripControls(title).replace(/\s+/g, " ").trim() || "Agentic chat conversation";
  const lines: string[] = ["---", `title: ${yamlString(title)}`];
  if (info?.createdAt) lines.push(`created: ${info.createdAt}`);
  if (info?.updatedAt) lines.push(`updated: ${info.updatedAt}`);
  lines.push("source: agentic-chat", "---", "", `# ${heading}`, "");

  const toolResults = collectToolResults(messages);
  for (const message of messages) {
    lines.push(...renderMessage(message, toolResults, artifactText));
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

type ToolResultLookup = ReturnType<typeof collectToolResults>;

function renderMessage(
  message: AgentMessage,
  toolResults: ToolResultLookup,
  artifactText: ReadonlyMap<string, string>,
): string[] {
  if (message.role === "user") return renderUserMessage(message, artifactText);
  if (message.role === "assistant") return renderAssistantMessage(message, toolResults);
  return [];
}

function renderUserMessage(message: AgentMessage, artifactText: ReadonlyMap<string, string>): string[] {
  if (isSummaryMessage(message)) {
    const summary = messageText(message).trim();
    return summary ? ["## Summary of earlier conversation", "", summary, ""] : [];
  }
  const report = parseSubagentReport(messageText(message));
  if (report) return renderSubagentReport(report, artifactText);
  // Same strip as the chat, so exports read like the transcript.
  const text = stripPromptPreamble(messageText(message)).trim();
  return text ? ["## You", "", text, ""] : [];
}

function renderSubagentReport(report: ParsedSubagentReport, artifactText: ReadonlyMap<string, string>): string[] {
  const suffix = REPORT_STATUS[report.status] ?? "";
  const body = nestHeadings(reportBody(report, artifactText).trim());
  const lines = [`## Subagent report: ${report.agent}${suffix}`, ""];
  if (body) lines.push(body, "");
  return lines;
}

/** A report's own headings start below the "## Subagent report" line; code blocks stay as they are. */
function nestHeadings(body: string): string {
  let fence = "";
  const lines = body.split("\n").map((line) => {
    const opening = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    const mark = opening?.[1] ?? "";
    const rest = line.slice(opening?.[0].length ?? 0);
    // Only a bare fence of the same kind, at least as long, closes a block.
    const toggles = mark !== "" && (!fence || (mark.startsWith(fence) && !rest.trim()));
    if (toggles) fence = fence ? "" : mark;
    return { line, level: fence || toggles ? 0 : (/^ {0,3}(#{1,6})(?=\s)/.exec(line)?.[1].length ?? 0) };
  });
  const top = Math.min(...lines.map((entry) => entry.level || 7));
  const shift = Math.max(0, 3 - top);
  return lines.map(({ line, level }) => (level ? line.replace(/#+/, "#".repeat(Math.min(6, level + shift))) : line)).join("\n");
}

function reportBody(report: ParsedSubagentReport, artifactText: ReadonlyMap<string, string>): string {
  if (report.artifactId) {
    return artifactText.get(report.artifactId) ?? report.summary ?? STORED_ONLY;
  }
  // A stopped child has no report; its body is only an instruction for the model.
  if (report.summary || report.status === "aborted") return report.summary ?? "";
  return reportText(report).replace(MODEL_NOTES, "");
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
    const result = toolResults.get(call.id);
    const errored = failed || result?.isError ? " (error)" : "";
    lines.push(`- \`${call.name}\`${errored}${askedAndAnswered(result)}`);
  }
  if (calls.length > 0) lines.push("");
  if (text) lines.push(text, "");
  if (error) lines.push(`Error: ${error}`, "");
  else if (failed && !text && calls.length === 0) lines.push("The reply failed before any content.", "");
  return lines;
}

/** What `ask_user` asked and what the user picked, on one line; empty for every other tool. */
function askedAndAnswered(result: unknown): string {
  const details = (result as { details?: { kind?: unknown; status?: unknown; question?: unknown; answer?: unknown } } | undefined)?.details;
  if (details?.kind !== "ask_user" || details.status !== "answered" || typeof details.question !== "string" || typeof details.answer !== "string") return "";
  const oneLine = (value: string) => value.replace(/\s+/g, " ").trim();
  return `: ${oneLine(details.question)} → ${oneLine(details.answer)}`;
}

/** Filename for an exported session: sanitized title + a UTC timestamp, `.md` by default. */
export function exportFileName(info: SessionInfo | undefined, now: number, extension = ".md"): string {
  const stamp = new Date(now).toISOString().slice(0, 19).replace("T", " ").replaceAll(":", "-");
  const suffix = ` ${stamp}${extension}`;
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
