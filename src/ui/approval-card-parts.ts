import { allowedNote, scriptCardLine, sendsNotesLine, type ScriptApprovalPreview } from "../codemode/script-card";
import type { AutoCardCause } from "../agent/auto-judge";
import { acHook } from "./test-hooks";

/** A script asks once for all its tools: one row per tool with its risk, and the source folded. Returns the description line. */
export function renderScriptApproval(body: HTMLElement, script: ScriptApprovalPreview): HTMLElement {
  const desc = body.createDiv({ cls: "agentic-chat-approval-desc", text: scriptCardLine(script.tools) });
  const sends = sendsNotesLine(script.tools);
  if (sends) acHook(body.createEl("p", { cls: "agentic-chat-approval-warning", text: sends }), "script-sends-notes");
  const list = body.createEl("ul", { cls: "agentic-chat-script-tools" });
  for (const tool of script.tools) {
    const row = acHook(list.createEl("li", { cls: "agentic-chat-script-tool" }), "script-tool");
    row.createSpan({ cls: "agentic-chat-script-tool-label", text: `${tool.label} ` });
    row.createEl("code", { text: tool.name });
    row.createEl("p", { cls: tool.warn ? "agentic-chat-approval-warning" : "agentic-chat-approval-note", text: tool.note });
    if (tool.allowedBy) row.createEl("p", { cls: "agentic-chat-approval-note", text: allowedNote(tool.allowedBy) });
  }
  const source = body.createEl("details", { cls: "agentic-chat-approval-details" });
  source.createEl("summary", { text: "Script" });
  source.createEl("pre", { cls: "agentic-chat-approval-args", text: script.source });
  return desc;
}

const AUTO_CARD_TEXT: Record<AutoCardCause, string> = {
  requested: "Auto is not sure that you asked for all of this.",
  forbidden: "Auto thinks that you may have said not to do this.",
  harmful: "Auto thinks that this may lose or send something.",
  denied: "You denied this change before.",
  failed: "Auto could not check this.",
  provider: "Auto needs an OpenRouter model in this chat.",
  "spend-cap": "This chat reached its spend cap, so Auto did not check this.",
  "new-message": "You wrote a message while Auto checked this.",
  "chat-too-long": "This chat is too long for Auto to check. Start a new chat to use it again.",
  "call-too-long": "This change is too long for Auto to check.",
};

/** Why Auto mode left this card. */
export function renderAutoNote(body: HTMLElement, cause: AutoCardCause): void {
  acHook(body.createEl("p", { cls: "agentic-chat-approval-note", text: AUTO_CARD_TEXT[cause] }), "approval-auto");
}

/** What "Allow in this chat" grants: the tool, for a script the tools its card asks for, or small script edits. */
export function grantedToolNames(request: { toolName: string; script?: ScriptApprovalPreview; changes?: unknown }): string {
  if (request.changes) return "small script edits";
  if (!request.script) return request.toolName;
  const asked = request.script.tools.filter((tool) => !tool.allowedBy && !tool.later).map((tool) => tool.name);
  return [...asked, ...(request.script.asksItself ? [request.toolName] : [])].join(", ");
}

/** The arguments as indented JSON, for a card with no richer preview. */
export function previewArgs(args: unknown): string {
  try {
    return JSON.stringify(args, null, 2) ?? "(no arguments)";
  } catch {
    return String(args);
  }
}
