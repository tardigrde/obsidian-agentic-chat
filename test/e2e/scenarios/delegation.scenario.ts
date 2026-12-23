import { browser } from "@wdio/globals";
import { submitComposer, waitForIdle, waitForTranscript } from "../support/chat";
import { addServerInSettings, removeStubPackage } from "../support/mcp-scenario";
import { startMcpStub, stopMcpStub } from "../support/mcp-stub";
import { addProfiles, requestOf, senders, waitForPill } from "../support/profiles";
import { setAgentMode, type Scenario } from "../support/scenario";
import { must, restartPlugin, storedText } from "../support/settings-scenario";
import { closeAgenticChatSettings, openAgenticChatSettings, readAgenticChatSettings, readSettingSelect, selectSettingsTab, setSettingSelect, waitForSetting } from "../support/settings-ui";
import { pickSuggestion } from "../support/suggest";
import { expectUserSees } from "../support/visible";
import { fail, held, onlyWhen, text, tool, type GatewayTurn } from "../../support/fake-gateway";

/** What the agent hands on, and what it may not do: subagents, their reports, their profile, and a stored Deny. */

type Body = Record<string, unknown> | undefined;
const bodyText = (body: Body): string => JSON.stringify(body ?? {});
/** The report of this call, or of any call, by its header: the prompt and the tool result name the bare tag. */
const reported = (body: Body, callId = ""): boolean => new RegExp(`<subagent_report id=[^>]* call=\\\\"${callId}`).test(bodyText(body));

/**
 * One prompt that starts one explorer. The turns are matched by what a request
 * holds: `prompt` is only in the parent's requests, and only the child's lack it.
 * Give each prompt its own `callId`.
 */
function delegate(options: { prompt: string; callId: string; args?: Record<string, unknown>; child: GatewayTurn; waiting: string; final: string }): GatewayTurn[] {
  const parent = (body: Body): boolean => bodyText(body).includes(options.prompt);
  const started = (body: Body): boolean => bodyText(body).includes(`"tool_call_id":"${options.callId}"`);
  const task = `TASK-${options.callId}`;
  return [
    onlyWhen((body) => parent(body) && !started(body), tool("subagent", { agent: "explorer", task, ...options.args }, { id: options.callId })),
    onlyWhen((body) => !parent(body) && bodyText(body).includes(task), options.child),
    onlyWhen((body) => parent(body) && started(body) && !reported(body), text(options.waiting)),
    onlyWhen((body) => parent(body) && reported(body), text(options.final)),
  ];
}

const SUBAGENT_BLOCK = '[data-ac="activity"]:has([data-ac="step"].is-subagent)';

/** The headline of the block that holds the last subagent row, and whether its icon has the green of the theme. */
async function headline(): Promise<{ state: string; text: string; green: boolean }> {
  return await browser.execute((selector) => {
    const block = Array.from(document.querySelectorAll<HTMLElement>(selector)).at(-1);
    const icon = block?.querySelector<HTMLElement>('[data-ac="activity-head"] .agentic-chat-status-icon');
    const probe = document.body.appendChild(document.createElement("span"));
    probe.style.color = "var(--color-green)";
    const green = icon ? getComputedStyle(icon).color === getComputedStyle(probe).color : false;
    probe.remove();
    return { green, state: block?.getAttribute("data-ac-state") ?? "", text: block?.querySelector<HTMLElement>('[data-ac="activity-head"]')?.innerText.replace(/\s+/g, " ").trim() ?? "" };
  }, SUBAGENT_BLOCK);
}

async function waitForHeadline(state: string, says: RegExp, why: string): Promise<void> {
  try {
    await browser.waitUntil(async () => ((now) => now.state === state && says.test(now.text) && now.green === (state === "done"))(await headline()), { timeout: 15_000 });
  } catch {
    throw new Error(`${why}: the headline is ${JSON.stringify(await headline())}, expected ${state} and ${String(says)}, green only when done`);
  }
  await expectUserSees(`${SUBAGENT_BLOCK} [data-ac="activity-head"]`);
}

export const headlineFollowsChild: Scenario = {
  id: "SUB-headline-follows-child",
  claims: ["SUB-10"],
  turns: [
    ...delegate({ prompt: "delegate the good one", callId: "call_good", child: held(text("All good.")), waiting: "The good one is on its way.", final: "The good one is done." }),
    ...delegate({ prompt: "delegate the slow one", callId: "call_slow", child: held(text("Too late.")), waiting: "The slow one is on its way.", final: "unused" }),
    ...delegate({ prompt: "delegate the bad one", callId: "call_bad", child: held(fail(400, "the child broke")), waiting: "The bad one is on its way.", final: "The bad one failed." }),
  ],
  act: async (gateway) => {
    // The parent's turn is over, and the headline still says that the child runs.
    const start = async (name: string): Promise<void> => {
      await submitComposer(`delegate the ${name} one`);
      await waitForTranscript(`The ${name} one is on its way.`, 30_000);
      await waitForIdle();
      await waitForHeadline("running", /^Running 1 subagent/, `the ${name} child runs`);
    };
    await start("good");
    gateway.release();
    await waitForTranscript("The good one is done.", 30_000);
    await waitForIdle();
    await waitForHeadline("done", /^(?!.*(running|stopped|failed)).+/i, "the good child ended");

    await submitComposer("/new");
    await waitForIdle();
    await start("slow");
    await browser.execute(() => Array.from(document.querySelectorAll<HTMLElement>('[data-ac="subagent-stop"]')).at(-1)?.click());
    await waitForHeadline("partial", /1 stopped/, "the user stopped the child");
    gateway.release();

    await submitComposer("/new");
    await waitForIdle();
    await start("bad");
    gateway.release();
    await waitForTranscript("The bad one failed.", 30_000);
    await waitForIdle();
    await waitForHeadline("error", /1 failed/, "the child failed");
  },
  expect: { sees: ["The bad one failed."] },
};

const SHORT_REPORT = "SHORT-REPORT-6120 four herons.";
const LONG_REPORT = `LONG-REPORT-HEAD ${"detail about the herons. ".repeat(500)} LONG-REPORT-TAIL`;
const times = (body: Body, part: string): number => bodyText(body).split(part).length - 1;

export const reportReachesModelOnce: Scenario = {
  id: "SUB-report-reaches-model-once",
  claims: ["SUB-12"],
  turns: [
    ...delegate({ prompt: "delegate the short report", callId: "call_short", child: held(text(SHORT_REPORT)), waiting: "Waiting for the short one.", final: "Four herons." }),
    onlyWhen((body) => bodyText(body).includes("and once more"), text("Still four.")),
    ...delegate({ prompt: "delegate the long report", callId: "call_long", child: held(text(LONG_REPORT)), waiting: "Waiting for the long one.", final: "It is stored." }),
  ],
  act: async (gateway) => {
    // Each child answers only after the parent's turn has ended: a faster one joins that turn, with one request less.
    await submitComposer("delegate the short report");
    await waitForTranscript("Waiting for the short one.", 30_000);
    await waitForIdle();
    gateway.release();
    await waitForTranscript("Four herons.", 40_000);
    await waitForIdle();
    await submitComposer("and once more");
    await waitForTranscript("Still four.", 30_000);
    await submitComposer("/new");
    await waitForIdle();
    await submitComposer("delegate the long report");
    await waitForTranscript("Waiting for the long one.", 30_000);
    await waitForIdle();
    gateway.release();
    await waitForTranscript("It is stored.", 40_000);
  },
  expect: {
    sees: ["It is stored."],
    wire: {
      requests: 9,
      custom: (requests) => {
        const failures: string[] = [];
        const withReport = requests.filter((request) => reported(request.body));
        const short = withReport.filter((request) => bodyText(request.body).includes("the short report"));
        const long = withReport.filter((request) => bodyText(request.body).includes("the long report"));
        // The turn that got the report, and the turn after it.
        if (short.length !== 2) failures.push(`${short.length} requests hold the short report, expected 2`);
        for (const { body } of short) if (times(body, SHORT_REPORT) !== 1) failures.push(`a request holds the short report ${times(body, SHORT_REPORT)} times`);
        if (long.length !== 1) failures.push(`${long.length} requests hold the long report's message, expected 1`);
        for (const { body } of long) {
          if (!/artifact:[\w-]+/.test(bodyText(body))) failures.push("the model did not get the pointer to the stored report");
          for (const part of ["LONG-REPORT-HEAD", "LONG-REPORT-TAIL", "detail about the herons."]) if (times(body, part) > 0) failures.push(`the model got the text of the long report: ${part}`);
        }
        return failures;
      },
    },
  },
};

const LONG_ASK = "with some detail ".repeat(80);

export const subagentProfile: Scenario = {
  id: "SUB-profile-of-a-subagent",
  claims: ["SUB-13"],
  // `/compact` needs to know the context window of the chat's model.
  gateway: { models: [{ id: "work-model", context_length: 128_000 }] },
  turns: [
    ...delegate({ prompt: "delegate on this profile", callId: "call_same", child: text("Same profile."), waiting: "Waiting for the first.", final: "The first is done." }),
    ...delegate({ prompt: "delegate to my spare profile", callId: "call_spare", args: { profile: "Profile spare" }, child: text("Other profile."), waiting: "Waiting for the second.", final: "The second is done." }),
    onlyWhen((body) => bodyText(body).includes("delegate to a new profile") && !bodyText(body).includes('"tool_call_id":"call_new"'), tool("subagent", { agent: "explorer", task: "TASK-call_new", profile: "Profile new" }, { id: "call_new" })),
    onlyWhen((body) => bodyText(body).includes('"tool_call_id":"call_new"'), text("There is no such profile.")),
    onlyWhen((body) => !Array.isArray(body?.tools), text("Work so far, in short.")),
  ],
  act: async () => {
    await addProfiles(["work", "spare"]);
    const setup = async (): Promise<string> => {
      const { profiles, defaultProfile, provider } = await readAgenticChatSettings<Record<string, unknown>>();
      return JSON.stringify({ profiles, defaultProfile, provider });
    };
    const before = await setup();
    await submitComposer("/model");
    await pickSuggestion("Switch profile…");
    await pickSuggestion("Profile work");
    await waitForPill("work-model", "the switch of the chat");
    const say = async (prompt: string, answer: string): Promise<void> => {
      await submitComposer(`${prompt} ${LONG_ASK}`);
      await waitForTranscript(answer, 40_000);
      await waitForIdle();
    };
    await say("delegate on this profile", "The first is done.");
    await say("delegate to my spare profile", "The second is done.");
    await say("delegate to a new profile", "There is no such profile.");
    await submitComposer("/compact");
    await waitForTranscript("Compacted.", 30_000);
    await waitForPill("work-model", "after the subagents");
    must((await setup()) === before, "the agent changed the saved profiles");
  },
  expect: {
    session: { toolResults: { call_same: { isError: false }, call_spare: { isError: false }, call_new: { isError: true } } },
    wire: {
      custom: (requests) => {
        const senderOf = senders(requests);
        const kind = (body: Body): string => (bodyText(body).includes("delegate on this profile") ? (Array.isArray(body?.tools) ? "chat" : "compaction") : (/TASK-(call_\w+)/.exec(bodyText(body))?.[1] ?? "other"));
        const seen = new Map<string, Set<string>>();
        requests.forEach((request, index) => seen.set(kind(request.body), (seen.get(kind(request.body)) ?? new Set()).add(senderOf[index])));
        const wanted = { chat: requestOf("work"), call_same: requestOf("work"), call_spare: requestOf("spare"), compaction: requestOf("work") };
        const failures = Object.entries(wanted).filter(([name, sender]) => [...(seen.get(name) ?? [])].join() !== sender).map(([name, sender]) => `wire: ${name} went to ${JSON.stringify([...(seen.get(name) ?? [])])}, expected ${sender}`);
        if (seen.size !== 4) failures.push(`wire: requests of ${[...seen.keys()].join(", ")}`);
        // No tool takes a key or a setting, and only a subagent start names a profile, when the user asks.
        const tools = (requests[0]?.body?.tools as Array<{ function: { name: string; description: string; parameters?: { properties?: Record<string, unknown> } } }>) ?? [];
        const named = tools.flatMap(({ function: { name, parameters } }) => Object.keys(parameters?.properties ?? {}).filter((key) => /profile|key|secret|setting/i.test(key)).map((key) => `${name}.${key}`));
        if (named.join() !== "subagent.profile") failures.push(`wire: the tools take ${named.join(", ")}`);
        if (!/profile; set only when the user asks/.test(tools.find((entry) => entry.function.name === "subagent")?.function.description ?? "")) failures.push("wire: the model is not told to name a profile only when the user asks");
        return failures;
      },
    },
  },
};

/** Settings, Agent: the select of each tool that changes the vault, by tool name. */
async function changeToolRows(): Promise<Record<string, { label: string; value: string }>> {
  await waitForSetting("Per-tool overrides");
  return await browser.execute(() =>
    Object.fromEntries(
      Array.from(document.querySelectorAll<HTMLElement>(".setting-item"))
        .map((row) => ({
          label: row.querySelector<HTMLElement>(".setting-item-name")?.innerText.trim() ?? "",
          tool: /^(\w+) · mutating/.exec(row.querySelector<HTMLElement>(".setting-item-description")?.innerText.trim() ?? "")?.[1],
          value: row.querySelector<HTMLSelectElement>("select")?.value ?? "",
        }))
        .filter((row) => row.tool)
        .map((row) => [row.tool, { label: row.label, value: row.value }]),
    ),
  );
}

/** The echo tool of the one server of the added package: its id is made from the package and the server name. */
const ECHO = "mcp__plugin_e2e_mcp_e2e_27f2ba99c3ba__echo";

export const storedDenyBecomesRows: Scenario = {
  id: "APPR-stored-deny-becomes-rows",
  claims: ["APPR-14"],
  settings: { mcp: { enabled: true } },
  vault: { "Scenario/Keep.md": "keep me" },
  turns: [
    tool("write", { path: "Scenario/New.md", content: "no" }, { id: "call_w1" }),
    tool("delete", { path: "Scenario/Keep.md" }, { id: "call_d1" }),
    tool("search_tools", { query: "echo" }, { id: "call_f1" }),
    tool(ECHO, { text: "before" }, { id: "call_e1" }),
    text("All of it was refused."),
    tool("write", { path: "Scenario/New.md", content: "yolo" }, { id: "call_w3" }),
    tool(ECHO, { text: "in yolo" }, { id: "call_e3" }),
    text("YOLO refused it too."),
    tool("write", { path: "Scenario/New.md", content: "yes" }, { id: "call_w2" }),
    tool("search_tools", { query: "echo" }, { id: "call_f2" }),
    tool(ECHO, { text: "after" }, { id: "call_e2" }),
    tool("delete", { path: "Scenario/Keep.md" }, { id: "call_d2" }),
    text("The two rows work."),
  ],
  act: async () => {
    const stub = await startMcpStub();
    try {
      await addServerInSettings(stub.url);
      // What an older version stored: one Deny for everything that changes something, and a server that may run.
      const data = JSON.parse(await storedText()) as { approval: Record<string, unknown>; plugins: { mcpState: Record<string, Record<string, unknown>> } };
      data.approval = { mutating: "deny", perTool: {} };
      for (const server of Object.values(data.plugins.mcpState)) server.approval = "allow";
      await restartPlugin({ data });
      await submitComposer("change things");
      await waitForTranscript("All of it was refused.", 30_000);
      await waitForIdle();
      await setAgentMode("yolo");
      await submitComposer("change things in YOLO");
      await waitForTranscript("YOLO refused it too.", 30_000);
      await waitForIdle();
      await setAgentMode("safe");

      await openAgenticChatSettings();
      await selectSettingsTab("Agent");
      const rows = await changeToolRows();
      must(["write", "edit", "delete", "rename"].every((name) => name in rows), `the change tools of Settings are ${Object.keys(rows).join(", ")}`);
      const open = Object.entries(rows).filter(([, row]) => row.value !== "deny").map(([name, row]) => `${name}: ${row.value}`);
      must(open.length === 0, `not on Deny after the update: ${open.join(", ")}`);
      await setSettingSelect(rows.write.label, "allow");
      await selectSettingsTab("Advanced");
      await waitForSetting("Approval");
      must((await readSettingSelect("Approval")) === "deny", `the MCP server is on ${await readSettingSelect("Approval")} after the update`);
      await setSettingSelect("Approval", "allow");
      await closeAgenticChatSettings();
      await submitComposer("try again");
      await waitForTranscript("The two rows work.", 30_000);
    } finally {
      await closeAgenticChatSettings();
      await removeStubPackage();
      await stopMcpStub(stub.server);
    }
  },
  expect: {
    sees: ["All of it was refused.", "The two rows work."],
    vault: { created: { "Scenario/New.md": "yes" } },
    session: { toolResults: { call_w1: { isError: true }, call_d1: { isError: true }, call_e1: { isError: true }, call_w3: { isError: true }, call_e3: { isError: true }, call_w2: { isError: false }, call_e2: { isError: false }, call_d2: { isError: true } }, contains: ["echo: after"], absent: ["echo: before", "echo: in yolo"] },
    wire: { requests: 13 },
  },
};
