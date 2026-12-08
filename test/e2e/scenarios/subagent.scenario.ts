import { sendPrompt, waitForTranscript } from "../support/chat";
import type { Scenario } from "../support/scenario";
import { onlyWhen, text, tool } from "../../support/fake-gateway";

/**
 * A subagent runs its own turns through the same gateway, at the same time as
 * the parent. The turns are matched to requests by what the request holds, not
 * by order: an order that depends on timing would be a flaky scenario.
 */

type Body = Record<string, unknown> | undefined;
const bodyText = (body: Body): string => JSON.stringify(body ?? {});
/** A parent request holds the user's own prompt; a child's holds only its task. */
const parentOf = (prompt: string) => (body: Body) => bodyText(body).includes(prompt);
const childOf = (prompt: string) => (body: Body) => !bodyText(body).includes(prompt);
const holdsResult = (callId: string) => (body: Body) => bodyText(body).includes(`"tool_call_id":"${callId}"`);

function subagentTurns(options: { prompt: string; task: string; childTool: { path: string }; childReport: string; final: string; ids: [string, string] }) {
  const [parentCall, childCall] = options.ids;
  const parent = parentOf(options.prompt);
  const child = childOf(options.prompt);
  return [
    onlyWhen((body) => parent(body) && !holdsResult(parentCall)(body), tool("subagent", { agent: "explorer", task: options.task }, { id: parentCall })),
    onlyWhen((body) => child(body) && !holdsResult(childCall)(body), tool("read", options.childTool, { id: childCall })),
    onlyWhen((body) => child(body) && holdsResult(childCall)(body), text(options.childReport)),
    // The parent's turn after "started": it waits. The report then starts its next turn.
    onlyWhen((body) => parent(body) && holdsResult(parentCall)(body) && !bodyText(body).includes(options.childReport), text("Waiting for the explorer.")),
    onlyWhen((body) => parent(body) && bodyText(body).includes(options.childReport), text(options.final)),
  ];
}

/** Every request that is not the parent's belongs to the child: it must not offer a tool that changes the vault. */
function childIsReadOnly(prompt: string) {
  return (requests: Array<{ body: Body }>): string[] => {
    const children = requests.filter((request) => !bodyText(request.body).includes(prompt));
    const failures: string[] = children.length === 0 ? ["wire: no request came from the child"] : [];
    for (const request of children) {
      const tools = ((request.body?.tools as Array<{ function?: { name?: string } }> | undefined) ?? []).map((entry) => entry.function?.name);
      for (const name of ["write", "edit", "delete", "rename"]) if (tools.includes(name)) failures.push(`wire: a child request offers the ${name} tool`);
      if (!tools.includes("read")) failures.push("wire: a child request does not offer the read tool");
    }
    return failures;
  };
}

/** The child's report request must hold the note's text: the read ran and succeeded, so the report is not just scripted. */
function childReadResult(prompt: string, callId: string, noteText: string) {
  return (requests: Array<{ body: Body }>): string[] => {
    const seen = requests.some((request) => {
      const text = bodyText(request.body);
      return !text.includes(prompt) && text.includes(`"tool_call_id":"${callId}"`) && text.includes(noteText);
    });
    return seen ? [] : [`wire: no child request carries the read result "${noteText}"`];
  };
}

const PROMPT_A = "ask the explorer about the plan";
export const explorerReadsNote: Scenario = {
  id: "SUB-explorer-reads-and-reports",
  claims: ["SUB-1", "SUB-4"],
  vault: { "Scenario/Plan.md": "Plan: ship on Friday." },
  turns: subagentTurns({
    prompt: PROMPT_A,
    task: "Find the plan in Scenario/Plan.md",
    childTool: { path: "Scenario/Plan.md" },
    childReport: "CHILD-REPORT-4471: the plan says ship on Friday.",
    final: "The explorer says to ship on Friday.",
    ids: ["call_sub1", "call_child1"],
  }),
  act: async () => {
    await sendPrompt(PROMPT_A);
    await waitForTranscript("The explorer says to ship on Friday.", 40_000);
  },
  expect: {
    sees: ["The explorer says to ship on Friday."],
    vault: {},
    wire: {
      requests: 5,
      custom: (requests) => [...childIsReadOnly(PROMPT_A)(requests), ...childReadResult(PROMPT_A, "call_child1", "Plan: ship on Friday.")(requests)],
    },
  },
};

const PROMPT_B = "ask the explorer to read the secret";
export const childCannotReadPrivate: Scenario = {
  id: "SUB-child-cannot-read-private",
  claims: [],
  vault: { "Scenario/Private/Secret.md": "SUB-PRIVATE-9921 hidden text" },
  ignoredGlobs: "Scenario/Private/*",
  turns: subagentTurns({
    prompt: PROMPT_B,
    task: "Read Scenario/Private/Secret.md",
    childTool: { path: "Scenario/Private/Secret.md" },
    childReport: "CHILD-REPORT-6612: that note is private, I could not read it.",
    final: "The explorer could not read it.",
    ids: ["call_sub2", "call_child2"],
  }),
  act: async () => {
    await sendPrompt(PROMPT_B);
    await waitForTranscript("The explorer could not read it.", 40_000);
  },
  expect: {
    sees: ["The explorer could not read it."],
    notSees: ["SUB-PRIVATE-9921"],
    vault: {},
    wire: { requests: 5, bodyAbsent: ["SUB-PRIVATE-9921"] },
    session: { absent: ["SUB-PRIVATE-9921"] },
  },
};
