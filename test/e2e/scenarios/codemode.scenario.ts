import { $, $$, browser, expect } from "@wdio/globals";
import { allowApproval, denyApproval, openChat, PENDING_APPROVAL, sendPrompt, submitComposer, waitForApproval, waitForIdle, waitForRestoredTabs, waitForTranscript } from "../support/chat";
import { addServerInSettings, removeStubPackage } from "../support/mcp-scenario";
import { startMcpStub, stopMcpStub } from "../support/mcp-stub";
import type { Scenario } from "../support/scenario";
import { expectUserSees } from "../support/visible";
import { onlyWhen, text, tool, type GatewayTurn } from "../../support/fake-gateway";
import { bodyText, reported, type Body } from "../support/delegate";

/** Scripts (the codemode experiment): one run in the real worker, one card at most, read-only. */

const ON = { experiments: { codemode: true } };
const NOTES = {
  "Codemode/Projects/A.md": "---\ntags: [x]\n---\nAlpha, and `#code` is no tag",
  "Codemode/Projects/B.md": "---\ntags: [x, y]\n---\nBeta",
  "Codemode/Projects/C.md": "---\ntags: [y]\n---\nGamma",
};
const TAG_COUNT = `const list = await tools.vault_inspect({ action: "list", path: "Codemode/Projects" });
const counts = {};
for (const path of list.data.paths.filter((p) => p.endsWith(".md"))) {
  const note = await tools.vault_inspect({ action: "properties", path });
  for (const tag of [].concat(note.data.properties.tags ?? [])) counts[tag] = (counts[tag] ?? 0) + 1;
}
return "tags " + Object.keys(counts).sort().map((tag) => tag + "=" + counts[tag]).join(",");`;
/** The same count from the tags Obsidian indexed, which a script gets with a read. */
const INDEXED_TAG_COUNT = `const list = await tools.vault_inspect({ action: "list", path: "Codemode/Projects" });
const counts = {};
for (const path of list.data.paths.filter((p) => p.endsWith(".md"))) {
  const note = await tools.read({ path });
  for (const tag of note.data.tags) counts[tag] = (counts[tag] ?? 0) + 1;
}
return "tags " + Object.keys(counts).sort().map((tag) => tag + "=" + counts[tag]).join(",");`;
const tagScript = (id: string) => tool("run_script", { summary: "Count notes per tag", tools: ["vault_inspect"], source: TAG_COUNT }, { id });

export const statsScript: Scenario = {
  id: "CODE-stats-script",
  claims: ["TURN-16"],
  phone: true,
  settings: ON,
  vault: NOTES,
  turns: [tool("run_script", { summary: "Count notes per tag", tools: ["vault_inspect", "read"], source: INDEXED_TAG_COUNT }, { id: "call_c1" }), text("Two notes per tag.")],
  act: async () => {
    await sendPrompt("count notes per tag in Codemode/Projects");
    await waitForTranscript("Two notes per tag.", 30_000);
    // The row names the script by its summary, and it ran without a card.
    await $('[data-ac="activity-head"]').click();
    await expectUserSees('[data-ac="step"] .agentic-chat-step-arg');
    expect(await $('[data-ac="step"] .agentic-chat-step-arg').getText()).toBe("Count notes per tag");
    expect(await $('[data-ac="approval"]').isExisting()).toBe(false);
    // The open row lists the calls the script made: one list, three properties.
    // Tap the row's name: on a phone, a tap on the summary also shows it in a bubble that covers the row for 4 s.
    await $('[data-ac="step"] .agentic-chat-step-name').click();
    await expectUserSees('[data-ac="step"] .agentic-chat-step-script-run');
    expect(await $('[data-ac="step"] .agentic-chat-step-script-run').getText()).toContain("4 calls");
    expect(await $$('[data-ac="step"] .agentic-chat-step-script-calls li').length).toBe(4);
  },
  expect: {
    sees: ["Two notes per tag."],
    vault: {},
    session: { toolResults: { call_c1: { isError: false } }, contains: ["tags x=2,y=2"] },
    wire: { requests: 2, toolsOffered: ["run_script"], bodyContains: [{ request: 1, text: "tags x=2,y=2" }] },
  },
};

export const cardAllows: Scenario = {
  id: "CODE-card-allow",
  claims: ["APPR-15"],
  phone: true,
  settings: { ...ON, approval: { perTool: { vault_inspect: "ask" } } },
  vault: NOTES,
  turns: [tagScript("call_c2"), text("Counted after the card.")],
  act: async () => {
    await sendPrompt("count notes per tag");
    await waitForApproval(30_000);
    // One card for the whole run: its title is the summary, one row per declared tool.
    await expectUserSees(`${PENDING_APPROVAL} .agentic-chat-approval-title`);
    expect(await $(`${PENDING_APPROVAL} .agentic-chat-approval-title`).getText()).toBe("Count notes per tag");
    expect(await $$(`${PENDING_APPROVAL} [data-ac="script-tool"]`).length).toBe(1);
    await allowApproval();
    await waitForTranscript("Counted after the card.", 30_000);
    expect(await $$(PENDING_APPROVAL).length).toBe(0);
  },
  expect: {
    sees: ["Counted after the card."],
    vault: {},
    session: { toolResults: { call_c2: { isError: false } } },
    wire: { requests: 2, bodyContains: [{ request: 1, text: "tags x=2,y=2" }] },
  },
};

export const cardDenies: Scenario = {
  id: "CODE-card-deny",
  claims: ["APPR-15"],
  settings: { ...ON, approval: { perTool: { vault_inspect: "ask" } } },
  vault: NOTES,
  turns: [tagScript("call_c3"), text("The script did not run.")],
  act: async () => {
    await sendPrompt("count notes per tag");
    await waitForApproval(30_000);
    await denyApproval();
    await waitForTranscript("The script did not run.", 30_000);
  },
  expect: {
    sees: ["The script did not run."],
    vault: {},
    session: { toolResults: { call_c3: { isError: true } }, absent: ["tags x=2"] },
    wire: { requests: 2, bodyContains: [{ request: 1, text: "The user declined this action." }], bodyAbsent: ["tags x=2"] },
  },
};

const LINT = `const graph = await tools.vault_inspect({ action: "local_graph", path: "Codemode/Links.md" });
const hits = await tools.vault_inspect({ action: "search", kind: "content", path: "Codemode/Links.md", query: "thimble" });
return "broken=" + graph.data.unresolved.join(",") + " zones=" + hits.data.matches.map((m) => m.zone ?? "body").join(",");`;

/** The real metadata cache gives the links that have no note; the unit tests fake it. */
export const brokenLinks: Scenario = {
  id: "CODE-broken-links",
  claims: [],
  settings: ON,
  vault: { ...NOTES, "Codemode/Links.md": "See [[A]] and [[Old Spec]].\nthimble\n```\nthimble\n```\n" },
  turns: [tool("run_script", { summary: "Find broken links", tools: ["vault_inspect"], source: LINT }, { id: "call_c13" }), text("One broken link.")],
  act: async () => {
    // Obsidian resolves links in the background after a note appears.
    await browser.waitUntil(
      () => browser.executeObsidian(({ app }) => Object.keys(app.metadataCache.unresolvedLinks["Codemode/Links.md"] ?? {}).join() === "Old Spec"),
      { timeout: 15_000, timeoutMsg: "the metadata cache never resolved Codemode/Links.md" },
    );
    await sendPrompt("find broken links in Codemode/Links.md");
    await waitForTranscript("One broken link.", 30_000);
  },
  expect: {
    sees: ["One broken link."],
    vault: {},
    session: { toolResults: { call_c13: { isError: false } } },
    wire: { requests: 2, bodyContains: [{ request: 1, text: "broken=Old Spec zones=body,code block" }] },
  },
};

export const undeclaredCall: Scenario = {
  id: "CODE-undeclared-call",
  claims: ["APPR-16"],
  settings: ON,
  vault: NOTES,
  turns: [
    tool("run_script", { summary: "Call a tool it did not declare", tools: ["read"], source: 'try { await tools.vault_inspect({ action: "list" }); return "ran"; } catch (error) { return error.message; }' }, { id: "call_c4" }),
    text("The call was refused."),
  ],
  act: async () => {
    await sendPrompt("try an undeclared call");
    await waitForTranscript("The call was refused.", 30_000);
  },
  expect: {
    sees: ["The call was refused."],
    vault: {},
    session: { toolResults: { call_c4: { isError: false } } },
    wire: { requests: 2, bodyContains: [{ request: 1, text: "NotDeclared: tools.vault_inspect is not in this script" }] },
  },
};

const MARKER = "SCRIPT-PRIVATE-4417";

export const privateNoteBlocked: Scenario = {
  id: "CODE-private-blocked",
  claims: ["APPR-16"],
  settings: ON,
  vault: { "Codemode/Private/Secret.md": `The code is ${MARKER}.` },
  ignoredGlobs: "Codemode/Private/*",
  turns: [
    tool("run_script", { summary: "Read a private note", tools: ["read"], source: 'try { return (await tools.read({ path: "Codemode/Private/Secret.md" })).text; } catch (error) { return error.message.split(":")[0]; }' }, { id: "call_c5" }),
    text("That note is private."),
  ],
  act: async () => {
    await sendPrompt("read the secret with a script");
    await waitForTranscript("That note is private.", 30_000);
  },
  expect: {
    sees: ["That note is private."],
    notSees: [MARKER],
    vault: {},
    session: { absent: [MARKER] },
    wire: { requests: 2, bodyContains: [{ request: 1, text: "PrivatePath" }], bodyAbsent: [MARKER] },
  },
};

export const stopFrozenScript: Scenario = {
  id: "CODE-stop-frozen",
  claims: ["TURN-16"],
  phone: true,
  settings: ON,
  vault: {},
  turns: [tool("run_script", { summary: "Freeze in a regular expression", tools: ["read"], source: 'return /(a+)+$/.test("a".repeat(34) + "b");' }, { id: "call_c6" }), text("never sent")],
  act: async () => {
    await sendPrompt("run the slow script");
    await $('[data-ac="step"][data-ac-state="running"]').waitForExist({ timeout: 30_000 });
    // The program runs in the worker: the composer still takes typing (I-6).
    const input = await $('[data-ac="composer-input"]');
    await input.setValue("still typing");
    expect(await input.getValue()).toBe("still typing");
    await browser.execute(() => {
      const textarea = document.querySelector<HTMLTextAreaElement>('[data-ac="composer-input"]');
      if (textarea) {
        textarea.value = "";
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
      }
    });
    const stop = $('[data-ac="stop"]');
    await stop.waitForClickable({ timeout: 5_000, timeoutMsg: "Stop never came back after the composer was cleared" });
    await stop.click();
    await waitForIdle(10_000);
    expect(await $('[data-ac="step"]').getAttribute("data-ac-state")).not.toBe("running");
  },
  expect: {
    notSees: ["never sent"],
    vault: {},
    wire: { requests: 1 },
  },
};

export const experimentOff: Scenario = {
  id: "CODE-experiment-off",
  claims: [],
  vault: {},
  turns: [text("No scripts here.")],
  act: async () => {
    await sendPrompt("hello");
    await waitForTranscript("No scripts here.", 30_000);
  },
  expect: {
    sees: ["No scripts here."],
    vault: {},
    wire: { requests: 1, toolsAbsent: ["run_script"], bodyAbsent: ["run_script"] },
  },
};

/** The first script row of the chat, opened: how many calls it lists. */
async function openedScriptCalls(): Promise<number> {
  await $('[data-ac="activity-head"]').click();
  await $('[data-ac="step"] .agentic-chat-step-name').click();
  await expectUserSees('[data-ac="step"] .agentic-chat-step-script-run');
  return await $$('[data-ac="step"] .agentic-chat-step-script-calls li').length;
}

export const offAfterARun: Scenario = {
  id: "CODE-off-mid-chat",
  claims: ["TURN-16"],
  settings: ON,
  vault: NOTES,
  turns: [tagScript("call_c13"), text("Two notes per tag."), text("No script this time."), text("SUMMARY-OF-THE-CHAT"), text("Still a normal chat.")],
  act: async () => {
    await sendPrompt("count notes per tag in Codemode/Projects");
    await waitForTranscript("Two notes per tag.", 30_000);
    await browser.executeObsidian(async ({ app }) => {
      const plugin = (app as unknown as { plugins: { plugins: Record<string, { settings: { experiments: Record<string, boolean> }; saveSettings(): Promise<void> }> } }).plugins.plugins["agentic-chat"];
      plugin.settings.experiments.codemode = false;
      await plugin.saveSettings();
    });
    await sendPrompt("and now without");
    await waitForTranscript("No script this time.", 30_000);
    await submitComposer("/compact");
    await waitForTranscript("Compacted.", 30_000);
    await browser.executeObsidian(async ({ app }) => {
      const plugins = (app as unknown as { plugins: { disablePlugin(id: string): Promise<void>; enablePlugin(id: string): Promise<void> } }).plugins;
      await plugins.disablePlugin("agentic-chat");
      await plugins.enablePlugin("agentic-chat");
    });
    await openChat();
    await waitForTranscript("No script this time.", 30_000);
    await waitForRestoredTabs();
    // The old run keeps its record after the switch, the compaction, and the reload.
    expect(await openedScriptCalls()).toBe(4);
    await sendPrompt("one more question");
    await waitForTranscript("Still a normal chat.", 30_000);
  },
  expect: {
    sees: ["Two notes per tag.", "Still a normal chat."],
    vault: {},
    session: { toolResults: { call_c13: { isError: false } } },
    wire: {
      requests: 5,
      custom: (requests) =>
        requests.flatMap(({ body }, index) => {
          const names = ((body?.tools as Array<{ function?: { name?: string } }> | undefined) ?? []).map((entry) => entry.function?.name);
          if (index < 2) return names.includes("run_script") ? [] : [`wire: request ${index} does not offer run_script while the experiment is on`];
          return names.includes("run_script") ? [`wire: request ${index} still offers run_script after the experiment was turned off`] : [];
        }),
    },
  },
};

/** The stub server added in Settings as "e2e-mcp" (the MCP scenario package): its echo tool has this stable local name. */
const ECHO = "mcp__plugin_e2e_mcp_e2e_27f2ba99c3ba__echo";

export const mcpToolInScript: Scenario = {
  id: "CODE-mcp-script",
  claims: ["APPR-15"],
  settings: { ...ON, mcp: { enabled: true } },
  vault: {},
  // MCP tools are deferred: the model loads echo first, then declares it in the script.
  turns: [
    tool("search_tools", { query: "echo" }, { id: "call_c8" }),
    tool("run_script", { summary: "Echo through the MCP server", tools: [ECHO], source: `const r = await tools.${ECHO}({ text: "from a script" });\nreturn "said " + r.text;` }, { id: "call_c9" }),
    text("The server echoed."),
  ],
  act: async () => {
    const stub = await startMcpStub();
    try {
      await addServerInSettings(stub.url);
      await sendPrompt("echo through the server in a script");
      await waitForApproval(30_000);
      // An MCP tool asks: the card names its server and warns that it may change what the server can reach.
      await expectUserSees(`${PENDING_APPROVAL} [data-ac="script-tool"]`);
      expect(await $(`${PENDING_APPROVAL} [data-ac="script-tool"]`).getText()).toContain("may change anything its server can reach");
      // The vault promise covers only the built-in tools (APPR-16).
      expect(await $(`${PENDING_APPROVAL} .agentic-chat-approval-desc`).getText()).toContain("An MCP tool can, if its server can reach it.");
      await allowApproval();
      await waitForTranscript("The server echoed.", 30_000);
    } finally {
      await removeStubPackage();
      await stopMcpStub(stub.server);
    }
  },
  expect: {
    sees: ["The server echoed."],
    vault: {},
    session: { toolResults: { call_c9: { isError: false } }, contains: ["said echo: from a script"] },
    wire: { requests: 3, bodyContains: [{ request: 2, text: "said echo: from a script" }] },
  },
};

const CREATE_TICKET = "mcp__plugin_e2e_mcp_e2e_27f2ba99c3ba__create_ticket";

export const mcpChangeInScript: Scenario = {
  id: "CODE-mcp-change",
  claims: ["APPR-15", "APPR-16"],
  settings: { ...ON, mcp: { enabled: true } },
  vault: {},
  turns: [
    tool("search_tools", { query: "ticket" }, { id: "call_c40" }),
    tool(
      "run_script",
      { summary: "Create two tickets", tools: [CREATE_TICKET], source: `for (const title of ["Broken link", "Old date"]) await tools.${CREATE_TICKET}({ title });\nreturn { planned: 2 };` },
      { id: "call_c41" },
    ),
    text("Both tickets exist."),
  ],
  act: async () => {
    const stub = await startMcpStub({ ticketTool: true });
    try {
      await addServerInSettings(stub.url);
      await sendPrompt("create the two tickets");
      await waitForApproval(30_000);
      // The card shows each call with its values, and nothing was sent yet.
      await expectUserSees(`${PENDING_APPROVAL} [data-ac="script-change"]`);
      expect(await $(`${PENDING_APPROVAL} .agentic-chat-approval-desc`).getText()).toBe("2 MCP calls. Nothing is changed yet.");
      const rows = await $$(`${PENDING_APPROVAL} [data-ac="script-change"]`).map((row) => row.getText());
      expect(rows.map((row) => row.split("\n").slice(-1)[0])).toEqual(["title: Broken link", "title: Old date"]);
      expect(await $(`${PENDING_APPROVAL} [data-ac="script-changes"]`).getText()).toContain("which nothing can take back");
      expect(stub.tickets).toEqual([]);
      await allowApproval();
      await waitForTranscript("Both tickets exist.", 30_000);
      expect(stub.tickets).toEqual(["Broken link", "Old date"]);
    } finally {
      await removeStubPackage();
      await stopMcpStub(stub.server);
    }
  },
  expect: {
    sees: ["Both tickets exist."],
    vault: {},
    session: { toolResults: { call_c41: { isError: false } }, contains: ["created T-2"] },
    wire: { requests: 3, bodyContains: [{ request: 2, text: "created T-2" }] },
  },
};

export const yoloMcpScript: Scenario = {
  id: "CODE-yolo-mcp-script",
  claims: ["APPR-15"],
  mode: "yolo",
  settings: { ...ON, mcp: { enabled: true } },
  vault: {},
  turns: [
    tool("search_tools", { query: "echo" }, { id: "call_c10" }),
    tool("run_script", { summary: "Echo through the MCP server", tools: [ECHO], source: `const r = await tools.${ECHO}({ text: "in YOLO" });\nreturn "said " + r.text;` }, { id: "call_c11" }),
    text("Echoed without a card."),
  ],
  act: async () => {
    const stub = await startMcpStub();
    try {
      await addServerInSettings(stub.url);
      await sendPrompt("echo through the server in a script");
      // In Safe mode this script asks (CODE-mcp-script); YOLO lifts the server's ask.
      await waitForTranscript("Echoed without a card.", 30_000);
      expect(await $(PENDING_APPROVAL).isExisting()).toBe(false);
    } finally {
      await removeStubPackage();
      await stopMcpStub(stub.server);
    }
  },
  expect: {
    sees: ["Echoed without a card."],
    vault: {},
    session: { toolResults: { call_c11: { isError: false } }, contains: ["said echo: in YOLO"] },
    wire: { requests: 3, bodyContains: [{ request: 2, text: "said echo: in YOLO" }] },
  },
};

export const yoloAskRow: Scenario = {
  id: "CODE-yolo-ask-row",
  claims: ["APPR-15"],
  mode: "yolo",
  settings: { ...ON, approval: { perTool: { vault_inspect: "ask" } } },
  vault: NOTES,
  turns: [tagScript("call_c12"), text("Not counted.")],
  act: async () => {
    await sendPrompt("count notes per tag");
    // A per-tool Ask wins over YOLO: the one script card shows, and Deny stops the run.
    await waitForApproval(30_000);
    expect(await $(`${PENDING_APPROVAL} .agentic-chat-approval-title`).getText()).toBe("Count notes per tag");
    await denyApproval();
    await waitForTranscript("Not counted.", 30_000);
  },
  expect: {
    sees: ["Not counted."],
    vault: {},
    session: { toolResults: { call_c12: { isError: true } }, absent: ["tags x=2"] },
    wire: { requests: 2, bodyAbsent: ["tags x=2"] },
  },
};

/** One explorer that runs one script, then reports. The turns are matched by what a request holds: only the parent's hold the prompt. */
function explorerScript(options: { prompt: string; parentCall: string; childCall: string; source: string; report: string; final: string }): GatewayTurn[] {
  const parent = (body: Body): boolean => bodyText(body).includes(options.prompt);
  const holds = (body: Body, id: string): boolean => bodyText(body).includes(`"tool_call_id":"${id}"`);
  return [
    onlyWhen((body) => parent(body) && !holds(body, options.parentCall), tool("subagent", { agent: "explorer", task: "Count the tags" }, { id: options.parentCall })),
    onlyWhen((body) => !parent(body) && !holds(body, options.childCall), tool("run_script", { summary: "Count notes per tag", tools: ["vault_inspect"], source: options.source }, { id: options.childCall })),
    onlyWhen((body) => !parent(body) && holds(body, options.childCall), text(options.report)),
    onlyWhen((body) => parent(body) && holds(body, options.parentCall) && !reported(body, options.parentCall), text("The explorer is on its way.")),
    onlyWhen((body) => parent(body) && reported(body, options.parentCall), text(options.final)),
  ];
}

const CHILD_PROMPT = "let the explorer count the tags";
export const childScript: Scenario = {
  id: "CODE-child-script",
  claims: ["SUB-4"],
  settings: ON,
  vault: NOTES,
  turns: explorerScript({ prompt: CHILD_PROMPT, parentCall: "call_c20", childCall: "call_c21", source: TAG_COUNT, report: "CHILD-REPORT-8102: two notes per tag.", final: "The explorer counted two per tag." }),
  act: async () => {
    await sendPrompt(CHILD_PROMPT);
    await waitForTranscript("The explorer counted two per tag.", 40_000);
    expect(await $('[data-ac="approval"]').isExisting()).toBe(false);
  },
  expect: {
    sees: ["The explorer counted two per tag."],
    vault: {},
    wire: {
      requests: 5,
      // The script of the child really ran: its result is in the child's next request.
      custom: (requests) => {
        const child = requests.map((request) => bodyText(request.body)).filter((body) => !body.includes(CHILD_PROMPT));
        return child.some((body) => body.includes("tags x=2,y=2")) ? [] : ["wire: no child request holds the result of its script"];
      },
    },
  },
};

const CHILD_STOP_PROMPT = "let the explorer run the slow script";
export const childScriptStops: Scenario = {
  id: "CODE-child-script-stop",
  claims: ["SUB-2"],
  settings: ON,
  vault: {},
  turns: explorerScript({ prompt: CHILD_STOP_PROMPT, parentCall: "call_c22", childCall: "call_c23", source: 'return /(a+)+$/.test("a".repeat(34) + "b");', report: "never sent", final: "never sent either" }),
  act: async (gateway) => {
    await sendPrompt(CHILD_STOP_PROMPT);
    await waitForTranscript("The explorer is on its way.", 30_000);
    await waitForIdle();
    await gateway.waitForRequests(3);
    // The program hangs in its worker: only ending the worker ends the script.
    await browser.waitUntil(async () => await browser.execute(() => (document.querySelector('[data-ac="subagent-log"]')?.textContent ?? "").includes("run_script")), { timeout: 15_000, timeoutMsg: "the row never showed the script of the child" });
    await browser.execute(() => document.querySelector<HTMLElement>('[data-ac="subagent-stop"]')?.click());
    await browser.waitUntil(async () => /1 stopped/.test(await $('[data-ac="activity-head"]').getText()), { timeout: 15_000, timeoutMsg: "the child with a stuck script did not stop" });
  },
  expect: { notSees: ["never sent"], vault: {}, wire: { requests: 3 } },
};

const JOBS = {
  "Codemode/Jobs/One.md": "---\nstatus: finished\n---\nLog one, see [[Two]].\n",
  "Codemode/Jobs/Two.md": "---\nstatus: finished\n---\nLog two.\n",
  "Codemode/Jobs/Three.md": "---\nstatus: active\n---\nLog three.\n",
  "Codemode/Jobs/Empty.md": "",
  "Codemode/Job index.md": "- [[Codemode/Jobs/One|one]]\n- [[Codemode/Jobs/Two|two]]\n",
};
const ARCHIVE = `const { paths } = await tools.vault_inspect({ action: "search", kind: "files", path: "Codemode/Jobs", query: "*.md" });
let moved = 0;
for (const path of paths) {
  const note = await tools.read(path);
  if (!note.content) await tools.delete({ path });
  if (!/status: finished/.test(note.content)) continue;
  const newPath = path.replace("Jobs/", "Done/");
  await tools.rename({ path, newPath });
  await tools.set_properties({ path: newPath, properties: { archived: true } });
  moved++;
}
return "moved " + moved;`;
const CHANGE_TOOLS = ["vault_inspect", "read", "rename", "set_properties", "delete"];

/** The text of every file below `folder`, by path, straight from the disk. */
const filesIn = (folder: string) =>
  browser.executeObsidian(async ({ app }, root) => {
    const files = app.vault.getFiles().filter((file) => file.path.startsWith(root)).sort((a, b) => a.path.localeCompare(b.path));
    return Object.fromEntries(await Promise.all(files.map(async (file) => [file.path, await app.vault.adapter.read(file.path)] as const)));
  }, folder);

export const changesCard: Scenario = {
  id: "CODE-changes-card",
  claims: ["APPR-15", "CMD-24"],
  phone: true,
  settings: ON,
  vault: JOBS,
  turns: [tool("run_script", { summary: "Archive the finished jobs", tools: CHANGE_TOOLS, source: ARCHIVE }, { id: "call_c30" }), text("Two jobs are archived.")],
  act: async () => {
    const before = await filesIn("Codemode/Job");
    await sendPrompt("archive the finished jobs and delete the empty ones");
    await waitForApproval(30_000);
    // One card with the counts first and every change below it, before anything changed.
    await expectUserSees(`${PENDING_APPROVAL} .agentic-chat-approval-desc`);
    expect(await $(`${PENDING_APPROVAL} .agentic-chat-approval-desc`).getText()).toBe("1 delete, 2 property changes, 2 moves. Nothing is changed yet.");
    const rows = await $$(`${PENDING_APPROVAL} [data-ac="script-change"]`).map((row) => row.getText());
    expect(rows[0]).toBe("Codemode/Jobs/Empty.md");
    expect(rows).toHaveLength(5);
    await expectUserSees(`${PENDING_APPROVAL} [data-ac="approval-allow"]`);
    expect(await $(`${PENDING_APPROVAL} [data-ac="approval-allow"]`).getText()).toBe("Allow 5 changes");
    expect(await $(`${PENDING_APPROVAL} [data-ac="approval-always"]`).isExisting()).toBe(false);
    expect(await filesIn("Codemode/Job")).toEqual(before);
    await allowApproval();
    await waitForTranscript("Two jobs are archived.", 30_000);
    const after = await filesIn("Codemode/");
    expect(Object.keys(after).filter((path) => /\/(Jobs|Done)\//.test(path))).toEqual(["Codemode/Done/One.md", "Codemode/Done/Two.md", "Codemode/Jobs/Three.md"]);
    expect(after["Codemode/Done/One.md"]).toContain("archived: true");
    expect(after["Codemode/Job index.md"]).toBe("- [[One|one]]\n- [[Two|two]]\n");

    // One /undo brings back every byte, the links too.
    await submitComposer("/undo");
    await waitForTranscript("Undid 5 changes.", 30_000);
    expect(await filesIn("Codemode/Job")).toEqual(before);
  },
  expect: {
    sees: ["Two jobs are archived.", "Undid 5 changes."],
    vault: {},
    session: { toolResults: { call_c30: { isError: false } }, contains: ["All 5 changes were made: 1 delete, 2 property changes, 2 moves."] },
    wire: { requests: 2, bodyContains: [{ request: 1, text: "moved 2" }] },
  },
};

export const changesDenied: Scenario = {
  id: "CODE-changes-deny",
  claims: ["APPR-15"],
  settings: ON,
  vault: JOBS,
  turns: [tool("run_script", { summary: "Archive the finished jobs", tools: CHANGE_TOOLS, source: ARCHIVE }, { id: "call_c31" }), text("Nothing was archived.")],
  act: async () => {
    await sendPrompt("archive the finished jobs");
    await waitForApproval(30_000);
    await denyApproval();
    await waitForTranscript("Nothing was archived.", 30_000);
  },
  expect: {
    sees: ["Nothing was archived."],
    vault: {},
    session: { toolResults: { call_c31: { isError: true } }, absent: ["moved 2"] },
    wire: { requests: 2, bodyContains: [{ request: 1, text: "The user declined this action." }] },
  },
};

const MANY = 150;
const MANY_NOTES = Object.fromEntries(Array.from({ length: MANY }, (_, i) => [`Codemode/Many/N${i}.md`, `---\nstage: draft\n---\nText ${i}.\n`]));

export const changesStopped: Scenario = {
  id: "CODE-changes-stop",
  claims: ["APPR-15", "CMD-24"],
  settings: ON,
  vault: MANY_NOTES,
  turns: [
    tool("run_script", {
      summary: "Publish every note",
      tools: ["vault_inspect", "set_properties"],
      source: `const { paths } = await tools.vault_inspect({ action: "search", kind: "files", path: "Codemode/Many", query: "*.md", maxResults: 300 });
for (const path of paths) await tools.set_properties({ path, properties: { stage: "published" } });
return "published " + paths.length;`,
    }, { id: "call_c32" }),
    text("never sent"),
  ],
  act: async () => {
    await sendPrompt("publish every note in Many");
    await waitForApproval(40_000);
    await allowApproval();
    const published = async () => Object.values(await filesIn("Codemode/Many/")).filter((note) => note.includes("published")).length;
    await browser.waitUntil(async () => (await published()) > 0, { timeout: 15_000, interval: 20, timeoutMsg: "no note was published" });
    await $('[data-ac="stop"]').click();
    await waitForIdle(15_000);
    const done = await published();
    expect(done).toBeGreaterThan(0);
    expect(done).toBeLessThan(MANY);
    // The row tells the user the true number.
    if ((await $('[data-ac="activity-head"]').getAttribute("aria-expanded")) !== "true") await $('[data-ac="activity-head"]').click();
    await expectUserSees('[data-ac="script-changes-made"]');
    expect(await $('[data-ac="script-changes-made"]').getText()).toBe(`${done} of ${MANY} changes made`);
    await submitComposer("/undo");
    await waitForTranscript(`Undid ${done} changes.`, 30_000);
    expect(await published()).toBe(0);
  },
  expect: { notSees: ["never sent"], vault: {}, wire: { requests: 1 } },
};

/** A one-page PDF with one line of text. */
const pdf = (line: string): string => {
  const stream = `BT /F1 12 Tf 20 100 Td (${line}) Tj ET`;
  return [
    "%PDF-1.4",
    "1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj",
    "2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj",
    "3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 200]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj",
    `4 0 obj<</Length ${stream.length}>>stream\n${stream}\nendstream endobj`,
    "5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj",
    "trailer<</Root 1 0 R/Size 6>>",
    "%%EOF",
  ].join("\n");
};

export const documentScript: Scenario = {
  id: "CODE-document-script",
  claims: [],
  settings: ON,
  vault: { "Codemode/Bills/May.pdf": pdf("Total due: 120 EUR"), "Codemode/Bills/June.pdf": pdf("Total due: 75 EUR") },
  turns: [
    tool("search_tools", { query: "import document" }, { id: "call_c24" }),
    tool("run_script", {
      summary: "Add up the bills",
      tools: ["import_document", "artifact"],
      source: `let total = 0;
for (const path of ["Codemode/Bills/May.pdf", "Codemode/Bills/June.pdf"]) {
  const { artifactId } = await tools.import_document(path);
  const page = await tools.artifact({ action: "read", id: artifactId });
  total += Number(/Total due: (\\d+)/.exec(page.content)[1]);
}
return "sum " + total;`,
    }, { id: "call_c25" }),
    text("The bills are 195 EUR."),
  ],
  act: async () => {
    await sendPrompt("add up the bills");
    await waitForTranscript("The bills are 195 EUR.", 40_000);
  },
  expect: {
    sees: ["The bills are 195 EUR."],
    vault: {},
    session: { toolResults: { call_c25: { isError: false } }, contains: ["sum 195"] },
    wire: { requests: 3, bodyContains: [{ request: 2, text: "sum 195" }] },
  },
};
