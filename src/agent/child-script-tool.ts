import type { AgentTool } from "@earendil-works/pi-agent-core";
import { CHILD_RUN_SCRIPT_DESCRIPTION } from "../codemode/prompt";
import { createRunScriptTool, type RunScriptToolOptions, type ScriptGate } from "../codemode/run-script-tool";
import type { AfterToolCallContext, BeforeToolCallContext } from "./tool-call-controller";

/**
 * The `run_script` of a subagent. A script can call only the tools the child has,
 * and a child has no tool that changes the vault. It never shows a card: a tool
 * that asks refuses the run, as it refuses the child's direct call.
 */

export interface ChildScriptToolOptions {
  gate: () => ScriptGate;
  /** The child's other tools. */
  tools: readonly AgentTool[];
  /** Copies without per-chat state, used in place of the child's own (see `RunScriptToolOptions`). */
  scriptTools: readonly AgentTool[];
  /** `subagent:<n>`: the calls of the script belong to the child, so a Stop or an undo of the main agent does not touch them. */
  namespace: string;
  run?: NonNullable<RunScriptToolOptions["run"]>;
}

export function createChildScriptTool(options: ChildScriptToolOptions): AgentTool {
  const gate: ScriptGate = {
    declaredToolDecision: (name, tool) => options.gate().declaredToolDecision(name, tool),
    // The child's id makes the controller refuse the run in place of a card.
    confirmScriptRun: (request, grants, signal) =>
      options.gate().confirmScriptRun({ ...request, toolCallId: namespacedToolCallId(options.namespace, request.toolCallId) }, grants, signal),
    gateScriptCall: (context, grant, signal) => options.gate().gateScriptCall(namespaceBeforeToolCall(context, options.namespace), grant, signal),
    afterToolCall: (context) => options.gate().afterToolCall(namespaceAfterToolCall(context, options.namespace)),
  };
  return createRunScriptTool({
    gate: () => gate,
    activeTools: () => options.tools,
    hiddenTools: () => ({ deferred: new Set(), denied: new Set() }),
    scriptTools: options.scriptTools,
    description: CHILD_RUN_SCRIPT_DESCRIPTION,
    ...(options.run ? { run: options.run } : {}),
  }) as AgentTool;
}

export function namespaceBeforeToolCall(context: BeforeToolCallContext, namespace: string): BeforeToolCallContext {
  return {
    ...context,
    originToolCallId: context.originToolCallId ?? context.toolCall.id,
    toolCall: { ...context.toolCall, id: namespacedToolCallId(namespace, context.toolCall.id) },
  };
}

export function namespaceAfterToolCall(context: AfterToolCallContext, namespace: string): AfterToolCallContext {
  return { ...context, toolCall: { ...context.toolCall, id: namespacedToolCallId(namespace, context.toolCall.id) } };
}

function namespacedToolCallId(namespace: string, id: string): string {
  return `${namespace}:${id}`;
}
