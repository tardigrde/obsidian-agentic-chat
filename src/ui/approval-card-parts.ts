import { allowedNote, scriptCardLine, sendsNotesLine, type ScriptApprovalPreview } from "../codemode/script-card";
import { acHook } from "./test-hooks";

/** A script asks once for all its tools: one row per tool with its risk, and the source folded. Returns the description line. */
export function renderScriptApproval(body: HTMLElement, script: ScriptApprovalPreview): HTMLElement {
  const desc = body.createDiv({ cls: "agentic-chat-approval-desc", text: scriptCardLine(script.tools.length) });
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

/** What "Allow in this chat" grants: the tool, or for a script the tools its card asks for. */
export function grantedToolNames(request: { toolName: string; script?: ScriptApprovalPreview }): string {
  if (!request.script) return request.toolName;
  const asked = request.script.tools.filter((tool) => !tool.allowedBy).map((tool) => tool.name);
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
