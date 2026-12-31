import type { AgentEvent, AgentMessage } from "@earendil-works/pi-agent-core";

export interface AgentEventHandlerOptions {
  recordMessageEnd: (message: AgentMessage) => Promise<boolean | void>;
  onMessagePersisted?: (message: AgentMessage) => Promise<void> | void;
  recordAgentEnd: (messages: AgentMessage[]) => Promise<AgentMessage[] | void>;
  recordAuditEvent?: (event: AgentEvent) => Promise<void>;
  enforceSpendCap: () => void;
  setError: (error: unknown) => void;
  emitEvent: (event: AgentEvent) => void;
  hasActiveSession: () => boolean;
  refreshActiveSessionInfo: () => void;
  notifyChange: () => void;
}

export async function handleAgentRuntimeEvent(event: AgentEvent, options: AgentEventHandlerOptions): Promise<void> {
  try {
    await options.recordAuditEvent?.(event);
  } catch (error) {
    options.setError(error);
  }

  try {
    if (event.type === "message_end") {
      const persisted = await options.recordMessageEnd(event.message);
      if (persisted !== false) await options.onMessagePersisted?.(event.message);
      if (event.message.role === "assistant") {
        options.enforceSpendCap();
        // The cost is known now: let the cost alert see it after each model call, not only at turn end.
        options.notifyChange();
      }
      // A tool result ends a tool call of the last reply: a cap reached earlier stops the turn
      // here, after the last result and before the next model call.
      if (event.message.role === "toolResult") options.enforceSpendCap();
    }
    // A subagent dispatch accrues cost during tool execution; check here too so
    // a costly fan-out aborts as soon as it finishes, not only at the next turn.
    if (event.type === "tool_execution_end") options.enforceSpendCap();
    // The start of each model call is the last point to stop a turn whose cap was reached while tools ran.
    if (event.type === "turn_start") options.enforceSpendCap();
    if (event.type === "agent_end") {
      const recovered = await options.recordAgentEnd(event.messages);
      if (Array.isArray(recovered)) {
        for (const message of recovered) await options.onMessagePersisted?.(message);
        if (recovered.some((message) => message.role === "assistant")) options.enforceSpendCap();
      }
    }
  } catch (error) {
    options.setError(error);
  }

  options.emitEvent(event);
  // A saved user message makes a new chat one that a reload must keep, so its info is read again.
  const userSaid = event.type === "message_end" && event.message.role === "user";
  if (userSaid || event.type === "agent_end" || event.type === "agent_start") {
    if (options.hasActiveSession()) options.refreshActiveSessionInfo();
    options.notifyChange();
  }
}
