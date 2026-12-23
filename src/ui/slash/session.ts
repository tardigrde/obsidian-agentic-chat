
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { formatCompactionSummary } from "../../agent/compaction";
import { messageText, parseSubagentReport } from "../../agent/subagent-reports";
import { parseSessionEntries } from "../../session/jsonl";
import { EXPORT_FOLDER, exportFileName, hasExportableTurns, sessionToMarkdown } from "../../session/export";
import { writeVaultFile } from "../../vault/storage";
import { errorMessage } from "../../utils/errors";
import { SessionWorkflowController } from "../session-workflow-controller";
import { SessionListModal } from "../session-list-modal";
import type { SlashContext } from "./context";
import { showNotice } from "../notifications";

export function createSessionWorkflow(ctx: SlashContext): SessionWorkflowController {
  return new SessionWorkflowController({
    listSessions: () => ctx.service.listSessions(),
    activeSessionPath: () => ctx.service.getSessionInfo()?.path ?? null,
    clearSessions: () => ctx.clearAllSessions(),
    loadSession: (path) => void ctx.loadSession(path),
    deleteSession: (path) => ctx.deleteSessionFromList(path),
    renameSession: (path, name) => ctx.service.renameSession(path, name),
    openList: (sessions, activePath, callbacks) => {
      const modal = new SessionListModal(ctx.app, sessions, activePath, callbacks);
      ctx.register(() => modal.close()); // a plugin reload must not leave it over the new chat
      modal.open();
    },
    afterClear: () => ctx.createSessionActivationCoordinator().afterSessionsCleared(),
    renderer: ctx.workflowRenderer(),
  });
}

export function runSessions(ctx: SlashContext, arg: string): Promise<void> {
  return ctx.createSessionWorkflow().run(arg);
}

export async function newSession(ctx: SlashContext): Promise<void> {
  const coordinator = ctx.createSessionActivationCoordinator();
  try {
    await coordinator.startNewConversation(() => ctx.service.newSession());
  } catch (error) {
    ctx.renderErrorMessage(errorMessage(error));
  }
}

/** `/compact [instructions]`: rewrite older transcript turns into a summary now. */
export async function runCompact(ctx: SlashContext, instructions = ""): Promise<void> {
  ctx.clearEmptyState();
  const compactPart = instructions.trim() ? ` ${instructions.trim()}` : "";
  const display = `/compact${compactPart}`;
  const service = ctx.service;
  const sessionToken = service.getSessionToken();
  // A slash command never sends a user message, so neither bubble should leave
  // a pending local-render slot that would swallow the next user message_end.
  ctx.renderOutgoingUserMessage(display, [], undefined, false);
  const pending = showNotice("Compacting conversation…", 0);
  let result;
  try {
    result = await service.compactNow(instructions);
  } finally {
    pending.hide();
  }
  // The tab can close or another tab can become active while compaction runs:
  // its result belongs only to its own live, active tab (OWN-3).
  if (ctx.service !== service || service.getSessionToken() !== sessionToken) return;
  if (result.compacted) {
    ctx.renderTranscript(service.getMessages());
    // renderTranscript rebuilds the pane and drops the command bubble rendered
    // before compaction; put it back above the compact card.
    ctx.renderOutgoingUserMessage(display, [], undefined, false);
    ctx.syncChrome();
    const line = formatCompactionSummary(result);
    if (!ctx.showCompactionResult(line)) ctx.renderInfoMessage("Compact", [["result", line]]);
    return;
  }
  if (result.reason && isSavedCardReason(result.reason)) {
    // A skipped/stopped pass leaves a saved card in the history; redraw and put
    // the command bubble above it.
    ctx.renderTranscript(service.getMessages());
    ctx.renderOutgoingUserMessage(display, [], undefined, false);
    ctx.placeCompactionCard();
    ctx.syncChrome();
    if (result.reason !== "aborted") ctx.showServiceError();
    return;
  }
  ctx.renderInfoMessage("Compact", [["result", result.message]]);
  ctx.showServiceError();
}

function isSavedCardReason(reason: string): boolean {
  return reason === "no_gain" || reason === "summary_failed" || reason === "summary_empty" || reason === "aborted";
}

/** `/export [text|json]`: save the conversation as a Markdown note or its JSONL session file. */
export async function exportSession(ctx: SlashContext, arg = ""): Promise<void> {
  ctx.clearEmptyState();
  const format = arg.trim().toLowerCase();
  if (format && format !== "text" && format !== "json") {
    ctx.renderErrorMessage(`Unknown export format "${arg.trim()}". Use /export text or /export json.`);
    return;
  }
  const service = ctx.service;
  const sessionToken = service.getSessionToken();
  // Another chat can open while the files are read: the result does not belong in it.
  const isSameChat = () => ctx.service === service && service.getSessionToken() === sessionToken;
  // The whole chat, also what a compaction no longer sends to the model (CMD-13).
  const messages = service.getChatMessages();
  if (!hasExportableTurns(messages)) {
    ctx.renderInfoMessage("Export", [["Export", "Nothing to export yet — send a message first."]]);
    return;
  }
  try {
    const info = service.getSessionInfo();
    const json = format === "json";
    const content = json
      ? requireSessionHeader(await service.readActiveSession())
      : sessionToMarkdown(messages, info, await readReportArtifacts(service, messages));
    const file = await writeExport(ctx.app, info, json ? ".jsonl" : ".md", content);
    if (!isSameChat()) {
      showNotice(`Chat exported to ${file.path}`);
      return;
    }
    const rows: [string, string][] = [["Saved", file.path]];
    if (json) rows.push(["Note", 'Obsidian shows .jsonl files only when "Detect all file extensions" is on.']);
    ctx.renderInfoMessage("Export", rows);
  } catch (error) {
    if (!isSameChat()) {
      showNotice(`Chat export failed: ${errorMessage(error)}`);
      return;
    }
    ctx.renderErrorMessage(`Export failed: ${errorMessage(error)}`);
  }
}

/** Two exports in the same second get the same name: the later one is numbered. */
async function writeExport(app: SlashContext["app"], info: Parameters<typeof exportFileName>[0], extension: string, content: string) {
  const now = Date.now();
  for (let copy = 1; ; copy += 1) {
    const suffix = copy === 1 ? extension : ` (${copy})${extension}`;
    const path = `${EXPORT_FOLDER}/${exportFileName(info, now, suffix)}`;
    try {
      return await writeVaultFile(app, path, content);
    } catch (error) {
      if (copy >= 20 || !(await app.vault.adapter.exists(path))) throw error;
    }
  }
}

/** An emptied or torn file has no header: it is no transcript, so nothing is written. */
function requireSessionHeader(content: string): string {
  if (parseSessionEntries(content)[0]?.type !== "session") throw new Error("Session file is missing a session header.");
  return content;
}

/** Long subagent report bodies by artifact id; a failed read falls back to the saved preview. */
async function readReportArtifacts(
  service: SlashContext["service"],
  messages: readonly AgentMessage[],
): Promise<Map<string, string>> {
  const texts = new Map<string, string>();
  for (const message of messages) {
    if (message.role !== "user") continue;
    const id = parseSubagentReport(messageText(message))?.artifactId;
    if (!id || texts.has(id)) continue;
    try {
      texts.set(id, await service.readArtifactText(id));
    } catch {
      // Keep the preview from the message.
    }
  }
  return texts;
}

/** `/undo`: revert the agent's most recent vault change, reported in-pane. */
export async function runUndo(ctx: SlashContext): Promise<void> {
  ctx.clearEmptyState();
  const result = await ctx.service.undoLastChange();
  ctx.renderInfoMessage("Undo", [["result", result]]);
}
