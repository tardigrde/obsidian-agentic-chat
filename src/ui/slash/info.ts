import type { LoadedPlugin } from "../../plugins/loader";
import { buildDoctorReport, doctorDiagnosticsSummary } from "../../agent/doctor-report";
import { collectDoctorInput } from "../../agent/doctor-input";
import { errorMessage } from "../../utils/errors";
import { formatDetailedUsage } from "../format";
import { visibleCommands } from "../commands";
import { bindChatContext } from "../ownership";
import type { SlashContext } from "./context";

/**
 * `/doctor` (U4 #17): problems first, each with a fix; then the essentials;
 * then closed sections. It also appends a redacted `diagnostics` entry
 * (codes and counts) to the session, so the chaos miner sees what it saw.
 */
export async function runDoctor(ctx: SlashContext): Promise<void> {
  ctx.clearEmptyState();
  const scope = bindChatContext(ctx);
  const service = ctx.plugin.pluginService;
  let plugins: LoadedPlugin[];
  try {
    plugins = await service.reload();
    if (!scope.isSameConversation()) return;
    // Diagnostics come from the active session's runtime resources, which
    // only reload per turn; refresh them so the audit and the health rows
    // describe the same vault state.
    await scope.service.reloadRuntimeResources();
  } catch (error) {
    scope.ifCurrent(() => ctx.renderErrorMessage(`Doctor audit failed: ${errorMessage(error)}`));
    return;
  }
  if (!scope.isSameConversation()) return;
  const input = collectDoctorInput(scope.service, ctx.plugin.settings, plugins);
  const report = buildDoctorReport(input);
  scope.ifCurrent(() => ctx.renderDoctorReport(report));
  try {
    await scope.service.recordDiagnostics({ ...doctorDiagnosticsSummary(report, input) });
  } catch (error) {
    console.warn("Agentic Chat: could not save the /doctor summary to the session.", error);
  }
}

export function showUsage(ctx: SlashContext): void {
  const usage = ctx.service.getSessionUsage();
  ctx.clearEmptyState();
  ctx.renderInfoMessage(
    "Usage",
    usage.totalTokens > 0
      ? formatDetailedUsage(usage, {
          includesCompactedUsage: true,
          includesSubagentUsage: true,
          priceUnknown: ctx.service.isSessionPriceUnknown(),
        })
      : [["Usage", "No usage recorded yet for this conversation."]],
  );
}

export function showHelp(ctx: SlashContext): void {
  ctx.clearEmptyState();
  ctx.renderInfoMessage(
    "Slash commands",
    visibleCommands().map((command): [string, string] => {
      const argsPart = command.args ? ` ${command.args}` : "";
      return [`/${command.name}${argsPart}`, command.description];
    }),
  );
}
