import type { DoctorReport } from "../../agent/doctor-report";
import type { App } from "obsidian";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { AgenticChatHost } from "../../plugin-host";
import type { AgentService } from "../../agent/agent-service";
import type { ContextAttachment } from "../context-attachments";
import type { ActionRow, WorkflowRenderer } from "../workflow-renderer";
import type { SessionWorkflowController } from "../session-workflow-controller";
import type { SessionActivationCoordinator } from "../session-activation-coordinator";
import { createViewLifetime } from "../ownership";

/**
 * Narrow view of ChatView used by the slash handlers. Only the members the
 * handler modules really touch are listed here, so a handler cannot reach into
 * unrelated view internals.
 */
export interface SlashContext {
  service: AgentService;
  plugin: AgenticChatHost;
  app: App;
  /** Lifetime hooks so async slash work stops once the owning chat view closes or reopens. */
  isViewClosed?: () => boolean;
  openGeneration?: () => number;
  /** Run when the chat view closes (a plugin reload closes it). */
  register(cleanup: () => void): void;
  clearEmptyState: () => void;
  renderInfoMessage: (title: string, entries: Array<[string, string]>) => void;
  renderDoctorReport: (report: DoctorReport) => void;
  renderActionList: (title: string, subtitle: string, items: ActionRow[]) => void;
  renderErrorMessage: (message: string) => void;
  showServiceError: () => void;
  renderOutgoingUserMessage: (
    text: string,
    attachments: ContextAttachment[],
    images?: ImageContent[],
    pendingMessageEnd?: boolean,
  ) => (() => void) | void;
  renderTranscript: (messages: AgentMessage[]) => void;
  /** Add the `/compact` result to the Compact card; false when there is none. */
  showCompactionResult: (result: string) => boolean;
  /** Move the newest saved compaction notice/card below the `/compact` bubble. */
  placeCompactionCard: () => boolean;
  syncChrome: () => void;
  setComposerValue: (text: string) => void;
  inputEl: HTMLTextAreaElement;
  createSessionWorkflow(): SessionWorkflowController;
  createSessionActivationCoordinator(): SessionActivationCoordinator;
  workflowRenderer(): WorkflowRenderer;
  clearAllSessions(): Promise<number>;
  loadSession(path: string): Promise<void>;
  deleteSessionFromList(path: string): Promise<void>;
  activeNotePath: string | null;
}

/**
 * An async command can finish after its view closed, or in the next life of
 * that view. Its drawing members then do nothing. Members are replaced in place: `service` and the others stay live accessors.
 */
export function drawOnlyWhileOpen(ctx: SlashContext): SlashContext {
  const lifetime = createViewLifetime(ctx.isViewClosed, ctx.openGeneration);
  const whileOpen =
    <A extends unknown[], R>(draw: (...args: A) => R, closed: R) =>
    (...args: A): R => (lifetime.isLive() ? draw(...args) : closed);
  return Object.assign(ctx, {
    clearEmptyState: whileOpen(ctx.clearEmptyState, undefined),
    renderInfoMessage: whileOpen(ctx.renderInfoMessage, undefined),
    renderDoctorReport: whileOpen(ctx.renderDoctorReport, undefined),
    renderActionList: whileOpen(ctx.renderActionList, undefined),
    renderErrorMessage: whileOpen(ctx.renderErrorMessage, undefined),
    showServiceError: whileOpen(ctx.showServiceError, undefined),
    renderOutgoingUserMessage: whileOpen(ctx.renderOutgoingUserMessage, undefined),
    renderTranscript: whileOpen(ctx.renderTranscript, undefined),
    showCompactionResult: whileOpen(ctx.showCompactionResult, false),
    placeCompactionCard: whileOpen(ctx.placeCompactionCard, false),
    syncChrome: whileOpen(ctx.syncChrome, undefined),
    setComposerValue: whileOpen(ctx.setComposerValue, undefined),
  });
}
