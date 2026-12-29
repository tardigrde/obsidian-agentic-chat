import { describe, expect, it } from "vitest";
import type { AgentEvent, AgentMessage } from "@earendil-works/pi-agent-core";
import { handleAgentRuntimeEvent, type AgentEventHandlerOptions } from "../../../src/agent/agent-event-handler";

function userMessage(text = "hello"): AgentMessage {
  return { role: "user", content: [{ type: "text", text }], timestamp: 1 } as AgentMessage;
}

function assistantMessage(text = "ok"): AgentMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    stopReason: "stop",
    timestamp: 2,
  } as AgentMessage;
}

function options(events: string[], overrides: Partial<AgentEventHandlerOptions> = {}): AgentEventHandlerOptions {
  return {
    recordMessageEnd: async (message) => {
      events.push(`record-message:${message.role}`);
    },
    recordAgentEnd: async (messages) => {
      events.push(`record-agent:${messages.length}`);
    },
    enforceSpendCap: () => {
      events.push("enforce-cap");
    },
    setError: (error) => {
      events.push(`error:${error instanceof Error ? error.message : String(error)}`);
    },
    emitEvent: (event) => {
      events.push(`emit:${event.type}`);
    },
    hasActiveSession: () => true,
    refreshActiveSessionInfo: () => {
      events.push("refresh-session");
    },
    notifyChange: () => {
      events.push("notify");
    },
    ...overrides,
  };
}

describe("handleAgentRuntimeEvent", () => {
  it("records assistant message_end before enforcing the spend cap and emitting", async () => {
    const events: string[] = [];

    await handleAgentRuntimeEvent({ type: "message_end", message: assistantMessage() }, options(events));

    // `notify` lets the cost alert see this model call's cost now, not only at turn end.
    expect(events).toEqual(["record-message:assistant", "enforce-cap", "notify", "emit:message_end"]);
  });

  it("enforces the spend cap again when a tool result ends, so a cap reached earlier stops the turn after the last tool", async () => {
    const events: string[] = [];
    const toolResult = { role: "toolResult", toolCallId: "c1", content: [], timestamp: 3 } as unknown as AgentMessage;

    await handleAgentRuntimeEvent({ type: "message_end", message: toolResult }, options(events));

    expect(events).toEqual(["record-message:toolResult", "enforce-cap", "emit:message_end"]);
  });

  it("saves a user message, then reads the conversation's info again, and enforces no spend cap", async () => {
    const events: string[] = [];

    await handleAgentRuntimeEvent({ type: "message_end", message: userMessage() }, options(events));

    // Without the new info a new chat still counts as empty, and a reload would drop its tab.
    expect(events).toEqual(["record-message:user", "emit:message_end", "refresh-session", "notify"]);
  });

  it("enforces the spend cap after tool execution end events", async () => {
    const events: string[] = [];
    const event: AgentEvent = {
      type: "tool_execution_end",
      toolCallId: "call-1",
      toolName: "read",
      result: "ok",
      isError: false,
    };

    await handleAgentRuntimeEvent(event, options(events));

    expect(events).toEqual(["enforce-cap", "emit:tool_execution_end"]);
  });

  it("records agent_end, emits it, refreshes active session info, and notifies", async () => {
    const events: string[] = [];

    await handleAgentRuntimeEvent(
      { type: "agent_end", messages: [userMessage(), assistantMessage()] },
      options(events),
    );

    expect(events).toEqual(["record-agent:2", "emit:agent_end", "refresh-session", "notify"]);
  });

  it("captures persistence errors but still emits and notifies", async () => {
    const events: string[] = [];

    await handleAgentRuntimeEvent(
      { type: "agent_end", messages: [userMessage()] },
      options(events, {
        recordAgentEnd: async () => {
          events.push("record-agent");
          throw new Error("write failed");
        },
      }),
    );

    expect(events).toEqual(["record-agent", "error:write failed", "emit:agent_end", "refresh-session", "notify"]);
  });

  it("captures audit errors but still persists and emits the runtime event", async () => {
    const events: string[] = [];

    await handleAgentRuntimeEvent(
      { type: "message_end", message: assistantMessage() },
      options(events, {
        recordAuditEvent: async () => {
          events.push("audit");
          throw new Error("audit failed");
        },
      }),
    );

    expect(events).toEqual(["audit", "error:audit failed", "record-message:assistant", "enforce-cap", "notify", "emit:message_end"]);
  });

  it("records audit events before tool spend-cap enforcement", async () => {
    const events: string[] = [];
    const event: AgentEvent = {
      type: "tool_execution_end",
      toolCallId: "call-1",
      toolName: "read",
      result: "ok",
      isError: false,
    };

    await handleAgentRuntimeEvent(
      event,
      options(events, {
        recordAuditEvent: async (agentEvent) => {
          events.push(`audit:${agentEvent.type}`);
        },
      }),
    );

    expect(events).toEqual(["audit:tool_execution_end", "enforce-cap", "emit:tool_execution_end"]);
  });

  it("runs onMessagePersisted only after recordMessageEnd succeeds", async () => {
    const okEvents: string[] = [];
    await handleAgentRuntimeEvent(
      { type: "message_end", message: assistantMessage() },
      options(okEvents, {
        onMessagePersisted: async (message) => { okEvents.push(`persisted:${message.role}`); },
      }),
    );
    expect(okEvents).toEqual(["record-message:assistant", "persisted:assistant", "enforce-cap", "notify", "emit:message_end"]);

    const failEvents: string[] = [];
    await handleAgentRuntimeEvent(
      { type: "message_end", message: assistantMessage() },
      options(failEvents, {
        recordMessageEnd: async () => { failEvents.push("record-fail"); throw new Error("disk full"); },
        onMessagePersisted: async () => { failEvents.push("persisted"); },
      }),
    );
    expect(failEvents).toEqual(["record-fail", "error:disk full", "emit:message_end"]);
  });

  it("skips session-info refresh when no session is active", async () => {
    const events: string[] = [];

    await handleAgentRuntimeEvent(
      { type: "agent_start" },
      options(events, {
        hasActiveSession: () => false,
      }),
    );

    expect(events).toEqual(["emit:agent_start", "notify"]);
  });

  it("checks the spend cap at the start of each model call, so a lost tool result cannot skip it", async () => {
    const events: string[] = [];
    await handleAgentRuntimeEvent({ type: "turn_start" } as AgentEvent, options(events));
    expect(events).toContain("enforce-cap");
  });

  it("settles messages recovered during agent_end and skips onMessagePersisted when recordMessageEnd returns false", async () => {
    const msg = assistantMessage();
    const skipped: string[] = [];
    await handleAgentRuntimeEvent(
      { type: "message_end", message: msg },
      options(skipped, {
        recordMessageEnd: async () => false,
        onMessagePersisted: async () => { skipped.push("persisted"); },
      }),
    );
    expect(skipped).not.toContain("persisted");

    const recovered: string[] = [];
    await handleAgentRuntimeEvent(
      { type: "agent_end", messages: [msg] },
      options(recovered, {
        recordAgentEnd: async () => [msg],
        onMessagePersisted: async (message) => { recovered.push(`persisted:${message.role}`); },
      }),
    );
    expect(recovered).toContain("persisted:assistant");
    expect(recovered).toContain("enforce-cap");
  });
});
