import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { isSummaryMessage } from "../agent/compaction";
import { resultsOfReply, messageText, textAroundToolCalls, toolCalls } from "../agent/message-content";
import { parseSubagentReport, reportText, type ParsedSubagentReport } from "../agent/subagent-reports";
import { CHAT_CLOSED_MESSAGE } from "../agent/cap-stop";
import { sharedStepTarget, sharedText } from "../agent/step-row";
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
 * one `## You` and one `## Assistant` section per turn, with the text and the
 * tool calls in the order they came. A tool call is one line with its target.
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

  let turn: AssistantSection | undefined;
  const endTurn = (): void => {
    if (turn?.blocks.length) lines.push(turn.failed ? "## Assistant (error)" : "## Assistant", "", ...turn.blocks.flatMap((block) => [block, ""]));
    turn = undefined;
  };
  for (const [index, message] of messages.entries()) {
    if (message.role === "assistant") {
      turn ??= { blocks: [], failed: false, listOpen: false };
      addReply(turn, message, resultsOfReply(messages, index));
    } else if (message.role === "user") {
      endTurn();
      lines.push(...renderUserMessage(message, artifactText));
    }
  }
  endTurn();
  return `${lines.join("\n").trimEnd()}\n`;
}

type ToolResultLookup = ReturnType<typeof resultsOfReply>;

/** What the assistant wrote and did between two messages of the user. */
interface AssistantSection {
  blocks: string[];
  /** The last reply failed, so the turn did. */
  failed: boolean;
  /** The last block is a list of steps: the next step goes into it. */
  listOpen: boolean;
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

function addReply(turn: AssistantSection, message: AgentMessage, toolResults: ToolResultLookup): void {
  const calls = toolCalls(message);
  const { lead, after } = textAroundToolCalls(message);
  const rawError = (message as { errorMessage?: unknown }).errorMessage;
  const error = typeof rawError === "string" ? rawError.trim() : "";
  // The user left: nothing failed. The chat shows it the same way.
  const left = error === CHAT_CLOSED_MESSAGE;
  const failed = (error !== "" && !left) || (message as { stopReason?: unknown }).stopReason === "error";
  const addText = (text: string): void => {
    if (!text.trim()) return;
    turn.blocks.push(text.trim());
    turn.listOpen = false;
  };
  if (calls.length > 0 || lead.trim() || failed) turn.failed = failed;
  addText(lead);
  for (const call of calls) {
    const line = stepLine(call, toolResults.get(call.id), failed);
    if (turn.listOpen) turn.blocks.push(`${turn.blocks.pop() ?? ""}\n${line}`);
    else turn.blocks.push(line);
    turn.listOpen = true;
    addText(after.get(call.id) ?? "");
  }
  if (error) addText(left ? error : `Error: ${error}`);
  else if (failed && !lead.trim() && calls.length === 0) addText("The reply failed before any content.");
}

const MAX_TARGET_CHARS = 200;

/** One step: the tool, how it ended, and its note, query, or the script's summary. */
function stepLine(call: ReturnType<typeof toolCalls>[number], result: ReturnType<ToolResultLookup["get"]>, failed: boolean): string {
  const errored = stepEnd(result, failed);
  const answered = askedAndAnswered(result);
  if (answered) return `- \`${call.name}\`${errored}${answered}`;
  // The name of an MCP tool says it all.
  const arg = call.name.startsWith("mcp__") ? "" : sharedStepTarget(call.name, JSON.stringify(call.arguments));
  // As code: a `#` or a `[[` in it must not add a tag or a link to the vault.
  const target = arg.replace(/\s+/g, " ").replaceAll("`", "'").trim();
  const shown = target.length > MAX_TARGET_CHARS ? `${[...target].slice(0, MAX_TARGET_CHARS - 1).join("")}…` : target;
  const step = `- \`${call.name}\`${errored}`;
  return shown ? `${step}: \`${shown}\`` : step;
}

/** A change that changed nothing is refused for the model; for the user nothing went wrong. */
function stepEnd(result: ReturnType<ToolResultLookup["get"]>, failed: boolean): string {
  if (!failed && !result?.isError) return "";
  return !failed && result?.text.startsWith("No change:") ? " (no change)" : " (error)";
}

/** What `ask_user` asked and what the user picked, on one line; empty for every other tool. */
function askedAndAnswered(result: unknown): string {
  const details = (result as { details?: { kind?: unknown; status?: unknown; question?: unknown; answer?: unknown } } | undefined)?.details;
  if (details?.kind !== "ask_user" || details.status !== "answered" || typeof details.question !== "string" || typeof details.answer !== "string") return "";
  const oneLine = (value: string) => sharedText(value.replace(/\s+/g, " ").trim());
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
