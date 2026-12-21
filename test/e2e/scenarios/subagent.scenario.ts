import { sendPrompt, waitForTranscript } from "../support/chat";
import { expectUserSees } from "../support/visible";
import { attachNote, type Scenario } from "../support/scenario";
import { browser } from "@wdio/globals";
import { onlyWhen, held, text, tool } from "../../support/fake-gateway";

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

const PROMPT_D = "ask the explorer to read the plan file";
export const childNeverAsks: Scenario = {
  id: "SUB-child-ask-denied",
  claims: ["SUB-3"],
  // A read that would ask the user: a child cannot ask, so it must be denied.
  settings: { approval: { perTool: { read: "ask" } } },
  vault: { "Scenario/Plan.md": "CHILD-READ-4471 plan text" },
  turns: subagentTurns({
    prompt: PROMPT_D,
    task: "Read Scenario/Plan.md",
    childTool: { path: "Scenario/Plan.md" },
    childReport: "CHILD-REPORT-3312: the read was denied.",
    final: "The explorer could not read it.",
    ids: ["call_sub3", "call_child3"],
  }),
  act: async () => {
    await sendPrompt(PROMPT_D);
    await waitForTranscript("The explorer could not read it.", 40_000);
    const approvals = await browser.execute(() => document.querySelectorAll('[data-ac="approval"]').length);
    if (approvals > 0) throw new Error(`a subagent call showed ${approvals} approval card(s)`);
  },
  expect: {
    sees: ["The explorer could not read it."],
    notSees: ["CHILD-READ-4471"],
    vault: {},
    // The read never ran: its text never reaches any model request, and the child is told why.
    wire: {
      requests: 5,
      bodyAbsent: ["CHILD-READ-4471"],
      custom: (requests) => {
        const withResult = requests.map((request) => JSON.stringify(request.body ?? {})).filter((body) => body.includes('"tool_call_id":"call_child3"'));
        if (withResult.length === 0) return ["wire: the child's read result never reached a model"];
        if (!withResult.some((body) => body.includes("subagent cannot ask"))) return ["wire: the denied read result does not say a subagent cannot ask"];
        return [];
      },
    },
    session: { absent: ["CHILD-READ-4471"] },
  },
};

const PROMPT_E = "list the sources of the answer";
const READ_PATHS = Array.from({ length: 8 }, (_, index) => `Sources/Read${index + 1}.md`);
const ATTACHED_PATH = "Sources/Attached.md";

export const answerListsSources: Scenario = {
  id: "SUB-answer-source-chips",
  claims: ["SUB-9"],
  vault: Object.fromEntries([...READ_PATHS.map((path) => [path, `body of ${path}`]), [ATTACHED_PATH, "body of the attached note"]]),
  turns: [
    // Read 1..8, then read 1 again: the chip row must not repeat it.
    ...[...READ_PATHS, READ_PATHS[0]].map((path, index) => tool("read", { path }, { id: `call_s${index + 1}` })),
    text("Sources listed."),
  ],
  act: async () => {
    await attachNote(ATTACHED_PATH);
    await sendPrompt(PROMPT_E);
    await waitForTranscript("Sources listed.", 60_000);
    // A redraw (switch away and back) is the user's path to the answer drawn from its session.
    const selectTab = async (index: number): Promise<void> => {
      await browser.execute((target) => document.querySelectorAll<HTMLElement>('[data-ac="tab"]')[target]?.click(), index);
      await browser.waitUntil(async () => await browser.execute((target) => document.querySelectorAll<HTMLElement>('[data-ac="tab"]')[target]?.classList.contains("is-active"), index), { timeout: 5_000 });
    };
    await browser.execute(() => document.querySelector<HTMLElement>('[data-ac="tab-add"]')?.click());
    await browser.waitUntil(async () => (await browser.execute(() => document.querySelectorAll('[data-ac="tab"]').length)) >= 2, { timeout: 5_000 });
    await selectTab(1);
    await selectTab(0);
    const row = await browser.execute(() => {
      const answer = Array.from(document.querySelectorAll<HTMLElement>(".agentic-chat-assistant")).at(-1);
      return {
        titles: Array.from(answer?.querySelectorAll<HTMLElement>(".agentic-chat-source-chip") ?? []).map((el) => el.getAttribute("title")),
        more: answer?.querySelector<HTMLElement>(".agentic-chat-sources-more")?.innerText.trim() ?? "",
      };
    });
    const expected = [ATTACHED_PATH, ...READ_PATHS.slice(0, 7)];
    if (JSON.stringify(row.titles) !== JSON.stringify(expected)) throw new Error(`the chip row is ${JSON.stringify(row.titles)}, expected ${JSON.stringify(expected)}`);
    if (row.more !== "+1") throw new Error(`the overflow counter says ${JSON.stringify(row.more)}, expected "+1"`);
    // Clickable: the first chip opens its note.
    await browser.execute(() => {
      const answer = Array.from(document.querySelectorAll<HTMLElement>(".agentic-chat-assistant")).at(-1);
      answer?.querySelector<HTMLElement>(".agentic-chat-source-chip")?.click();
    });
    await browser.waitUntil(
      async () => await browser.executeObsidian(({ app }, path) => (app.workspace.getMostRecentLeaf()?.view as { file?: { path: string } } | undefined)?.file?.path === path, ATTACHED_PATH),
      { timeout: 10_000, timeoutMsg: "clicking a source chip did not open its note" },
    );
  },
  expect: {
    sees: ["Sources listed."],
    vault: {},
    wire: { requests: 10 },
  },
};

const PROMPT_C = "start an explorer and keep going";
export const stopParentKeepsChild: Scenario = {
  id: "SUB-stop-parent-keeps-child",
  claims: ["SUB-2"],
  vault: {},
  turns: [
    onlyWhen((body) => parentOf(PROMPT_C)(body) && !holdsResult("call_sp")(body), tool("subagent", { agent: "explorer", task: "Think about it" }, { id: "call_sp" })),
    // The child waits until the scenario releases it.
    onlyWhen((body) => childOf(PROMPT_C)(body), held(text("CHILD-REPORT-2290: finished after the parent stopped."))),
    // The parent's next request is held too, so the parent is still running when the user stops it.
    onlyWhen((body) => parentOf(PROMPT_C)(body) && holdsResult("call_sp")(body) && !bodyText(body).includes("CHILD-REPORT-2290"), held(text("Parent waits."))),
  ],
  act: async (gateway) => {
    await sendPrompt(PROMPT_C);
    await gateway.waitForRequests(3);
    await browser.$('[data-ac="stop"]').click();
    await browser.waitUntil(async () => (await browser.execute(() => document.querySelector('[data-ac="send"]')?.getAttribute("data-ac-state"))) !== "stop", { timeout: 10_000, timeoutMsg: "the parent never stopped" });
    // The child has its own Stop: release its answer, and the report still comes back.
    for (let index = 0; index < 3; index += 1) {
      try {
        gateway.release();
      } catch {
        break;
      }
    }
    // A stopped parent does not start another turn on its own, but the child's report still shows.
    await browser.waitUntil(async () => await browser.execute(() => Array.from(document.querySelectorAll<HTMLElement>('[data-ac="subagent-report"]')).some((el) => el.innerText.includes("CHILD-REPORT-2290"))), { timeout: 40_000, timeoutMsg: "the child's report never showed" });
  },
  expect: {
    vault: {},
  },
};

const PROMPT_FR = "ask the explorer for the long report";
/** A report over 8,000 characters is kept whole; the row shows its head and "Open full report" shows all of it. */
const LONG_REPORT = `LONG-REPORT-START ${"detail line about the plan. ".repeat(400)} LONG-REPORT-END-7731`;
export const fullReportOpens: Scenario = {
  id: "SUB-full-report-opens",
  claims: [],
  phone: true,
  vault: {},
  turns: [
    onlyWhen((body) => parentOf(PROMPT_FR)(body) && !holdsResult("call_fr1")(body), tool("subagent", { agent: "explorer", task: "Write the long report" }, { id: "call_fr1" })),
    onlyWhen((body) => childOf(PROMPT_FR)(body), text(LONG_REPORT)),
    onlyWhen((body) => parentOf(PROMPT_FR)(body) && holdsResult("call_fr1")(body) && !bodyText(body).includes("stored in full as artifact"), text("Waiting for the explorer.")),
    onlyWhen((body) => parentOf(PROMPT_FR)(body) && bodyText(body).includes("stored in full as artifact"), text("The long report is ready.")),
  ],
  act: async () => {
    await sendPrompt(PROMPT_FR);
    await waitForTranscript("The long report is ready.", 40_000);
    const head = await browser.execute(() => document.querySelector<HTMLElement>('[data-ac="subagent-report"]')?.innerText ?? "");
    if (!head.includes("LONG-REPORT-START")) throw new Error("the row does not show the head of the report");
    if (head.includes("LONG-REPORT-END-7731")) throw new Error("the row already shows the end of the report: it was not cut");
    await browser.execute(() => document.querySelector<HTMLElement>('[data-ac="subagent-report"] [data-ac="subagent-open-report"]')?.click());
    await browser.waitUntil(
      async () => await browser.execute(() => (document.querySelector<HTMLElement>(".agentic-chat-report-modal-body")?.innerText ?? "").includes("LONG-REPORT-END-7731")),
      { timeout: 10_000, timeoutMsg: "Open full report did not show the end of the report" },
    );
    // Close the modal and wait until it is gone: the next step needs a free composer/modal area.
    await browser.keys("Escape");
    await browser.waitUntil(async () => await browser.execute(() => document.querySelector(".modal-container") === null), { timeout: 5_000, timeoutMsg: "the report modal did not close" });

    // The reported-back block shows the vault-relative path and the same open button.
    await browser.execute(() => {
      const event = document.querySelector<HTMLElement>('[data-ac="subagent-event"]');
      if (!event) throw new Error("the reported-back block did not render");
      event.querySelector<HTMLElement>("summary")?.click();
    });
    await expectUserSees('[data-ac="subagent-event"] [data-ac="subagent-report-path"]');
    await expectUserSees('[data-ac="subagent-event"] [data-ac="subagent-open-report"]');
    const block = await browser.execute(() => {
      const event = document.querySelector<HTMLElement>('[data-ac="subagent-event"]');
      return {
        path: event?.querySelector<HTMLElement>('[data-ac="subagent-report-path"]')?.textContent ?? "",
        pre: event?.querySelector("pre")?.textContent ?? "",
        button: event?.querySelector<HTMLButtonElement>('[data-ac="subagent-open-report"]')?.textContent ?? "",
      };
    });
    const artifactDir = await browser.executeObsidian(({ app }) => {
      const plugin = (app as unknown as { plugins: { plugins: Record<string, { manifest: { id: string; dir?: string } }> } }).plugins.plugins["agentic-chat"];
      const pluginDir = plugin.manifest.dir ?? `${app.vault.configDir}/plugins/${plugin.manifest.id}`;
      return `${pluginDir}/artifacts`;
    });
    if (artifactDir.startsWith("/") || !block.path.startsWith(`${artifactDir}/`) || !block.path.endsWith(".txt")) {
      throw new Error(`the block does not show the vault-relative report path: ${block.path} (expected under ${artifactDir})`);
    }
    const artifactId = block.path.slice(block.path.lastIndexOf("/") + 1, -".txt".length);
    if (!block.pre.includes(`artifact:${artifactId}`)) {
      throw new Error(`the block's model text no longer names artifact:${artifactId}: ${block.pre}`);
    }
    if (block.button !== "Open full report") throw new Error(`the block button is not Open full report: ${block.button}`);
    await browser.execute(() => document.querySelector<HTMLElement>('[data-ac="subagent-event"] [data-ac="subagent-open-report"]')?.click());
    await browser.waitUntil(
      async () => await browser.execute(() => (document.querySelector<HTMLElement>(".agentic-chat-report-modal-body")?.innerText ?? "").includes("LONG-REPORT-END-7731")),
      { timeout: 10_000, timeoutMsg: "the report block's Open full report did not show the end of the report" },
    );
    await expectUserSees(".modal-container .modal");
    await browser.keys("Escape");
    await browser.waitUntil(async () => await browser.execute(() => document.querySelector(".modal-container") === null), { timeout: 5_000, timeoutMsg: "the report modal did not close" });

    // Reload/redraw from history keeps the same path and button.
    await browser.executeObsidian(({ app }) => {
      const leaf = app.workspace.getLeavesOfType("agentic-chat-chat-view")[0];
      const view = leaf?.view as unknown as { renderTranscript: (m: unknown[]) => void; service: { getMessages: () => unknown[] } };
      view.renderTranscript(view.service.getMessages());
    });
    await browser.execute(() => {
      const event = document.querySelector<HTMLElement>('[data-ac="subagent-event"]');
      event?.querySelector<HTMLElement>("summary")?.click();
    });
    await expectUserSees('[data-ac="subagent-event"] [data-ac="subagent-report-path"]');
    await expectUserSees('[data-ac="subagent-event"] [data-ac="subagent-open-report"]');
    const redrawn = await browser.execute(() => {
      const event = document.querySelector<HTMLElement>('[data-ac="subagent-event"]');
      return {
        path: event?.querySelector<HTMLElement>('[data-ac="subagent-report-path"]')?.textContent ?? "",
        button: event?.querySelector<HTMLButtonElement>('[data-ac="subagent-open-report"]')?.textContent ?? "",
      };
    });
    if (redrawn.path !== block.path || redrawn.button !== "Open full report") {
      throw new Error(`the redrawn report block lost its path or button: ${JSON.stringify(redrawn)}`);
    }
  },
  expect: {
    sees: ["The long report is ready."],
    vault: {},
  },
};
