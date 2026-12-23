import { onlyWhen, text, tool, type GatewayTurn } from "../../support/fake-gateway";

/** The scripted turns of a prompt that starts a subagent. */

export type Body = Record<string, unknown> | undefined;
export const bodyText = (body: Body): string => JSON.stringify(body ?? {});
/** The report of this call, or of any call, by its header: the prompt and the tool result name the bare tag. */
export const reported = (body: Body, callId = ""): boolean => new RegExp(`<subagent_report id=[^>]* call=\\\\"${callId}`).test(bodyText(body));

/**
 * One prompt that starts one explorer. The turns are matched by what a request
 * holds: `prompt` is only in the parent's requests, and only the child's lack it.
 * Give each prompt its own `callId`.
 */
export function delegate(options: { prompt: string; callId: string; args?: Record<string, unknown>; child: GatewayTurn; waiting: string; final: string }): GatewayTurn[] {
  const parent = (body: Body): boolean => bodyText(body).includes(options.prompt);
  const started = (body: Body): boolean => bodyText(body).includes(`"tool_call_id":"${options.callId}"`);
  const task = `TASK-${options.callId}`;
  return [
    onlyWhen((body) => parent(body) && !started(body), tool("subagent", { agent: "explorer", task, ...options.args }, { id: options.callId })),
    onlyWhen((body) => !parent(body) && bodyText(body).includes(task), options.child),
    onlyWhen((body) => parent(body) && started(body) && !reported(body, options.callId), text(options.waiting)),
    onlyWhen((body) => parent(body) && reported(body, options.callId), text(options.final)),
  ];
}
