import { describe, expect, it } from "vitest";
import { controlKey, fuzzAction, fuzzTargets, fuzzTurns, MCP_ECHO_TOOL, MCP_STUB_SERVER, seededRng } from "../../scripts/chaos/fuzz";
import { mcpToolPrefix } from "../../src/mcp/tool-names";
import { pluginMcpServerId } from "../../src/plugins/loader";
import { matchSelectOption, type ExplorerAction, type Observation, type UiElement } from "../../scripts/chaos/explorer-core";

const control = (ref: string, label: string, patch: Partial<UiElement> = {}): UiElement => ({ ref, window: 0, region: "chat", role: "button", label, ...patch });

function view(elements: UiElement[], patch: Partial<Observation> = {}): Observation {
  return {
    step: 1,
    windows: [{ index: 0, title: "vault", modalTitles: ["Agentic Chat"], notices: [], elements, hidden: 0 }],
    chat: { open: true, running: false, composer: "", errorPanels: 0, approvalOpen: false, overflowX: false, lastMessages: [] },
    vaultFiles: [],
    errors: [],
    signals: [],
    budget: { stepsLeft: 1, secondsLeft: 1, tokensLeft: 0 },
    ...patch,
  };
}

function plan(seed: number, elements: UiElement[], count = 200, tried = new Set<string>()): ExplorerAction[] {
  const rng = seededRng(seed);
  return Array.from({ length: count }, () => fuzzAction({ observation: view(elements), tried, commands: ["agentic-chat:open-chat"], rng }));
}

const clicks = (actions: ExplorerAction[], ref: string): number => actions.filter((action) => action.action === "click" && action.ref === ref).length;

describe("chaos random user", () => {
  it("makes the same choices for the same seed", () => {
    const elements = [control("w0e1", "Send"), control("w0e2", "New tab")];
    expect(plan(7, elements)).toEqual(plan(7, elements));
    expect(plan(7, elements)).not.toEqual(plan(8, elements));
    expect(fuzzTurns(seededRng(7), 20).map((turn) => turn.kind)).toEqual(fuzzTurns(seededRng(7), 20).map((turn) => turn.kind));
  });

  it("sometimes attaches a note to a message, and leaves a draft unsent", () => {
    const composer = control("w0e1", "Message", { role: "textarea" });
    const actions = plan(5, [composer], 600);
    const attached = actions.flatMap((action) => (action.action === "send" && action.attach ? [action.attach] : []));
    expect(attached.length).toBeGreaterThan(5);
    expect(attached).toContain("Notes/Plan #2");
    expect(actions.some((action) => action.action === "type" && action.ref === "w0e1" && action.submit === false)).toBe(true);
  });

  it("loads the MCP tool and then calls it", () => {
    const calls = fuzzTurns(seededRng(11), 400).map((turn) => (turn.kind === "tool" ? turn.name : turn.kind));
    const called = calls.flatMap((name, at) => (name === MCP_ECHO_TOOL ? [calls[at - 1]] : []));
    expect(called.length).toBeGreaterThan(3);
    expect(new Set(called)).toEqual(new Set(["search_tools"]));
  });

  it("names the stub's MCP tool as the plugin does", () => {
    expect(MCP_ECHO_TOOL).toBe(`${mcpToolPrefix(pluginMcpServerId(MCP_STUB_SERVER, MCP_STUB_SERVER))}echo`);
  });

  it("gives every fake answer its own mark and every tool call its own id", () => {
    const turns = fuzzTurns(seededRng(11), 400);
    const marks = JSON.stringify(turns).match(/ans-\d+-mark/g) ?? [];
    const ids = [...JSON.stringify(turns).matchAll(/"id":"(call_[^"]+)"/g)].map((match) => match[1]);
    expect(marks.length).toBeGreaterThan(50);
    expect(new Set(marks).size).toBe(marks.length);
    expect(ids.length).toBeGreaterThan(50);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("prefers controls nobody has used", () => {
    const old = control("w0e1", "Send");
    const actions = plan(3, [old, control("w0e2", "New tab")], 400, new Set([controlKey(old)]));
    expect(clicks(actions, "w0e2")).toBeGreaterThan(3 * clicks(actions, "w0e1"));
  });

  it("counts a control once although its label has a counter", () => {
    expect(controlKey(control("a", "Read 1 note 3s"))).toBe(controlKey(control("b", "Read 2 note 14s")));
  });

  it("keeps off Obsidian, the provider setup, disabled controls, and controls behind a dialog", () => {
    const targets = fuzzTargets(
      view([
        control("ok", "New tab"),
        control("files", "Welcome", { region: "files" }),
        control("nav", "Core plugins", { region: "settings-nav" }),
        control("key", "API key", { region: "settings" }),
        control("off", "Update", { disabled: true }),
        control("under", "Rename", { behind: true }),
        control("link", "Read more", { role: "a" }),
      ]),
    );
    expect(targets.map((element) => element.ref)).toEqual(["ok"]);
  });

  it("uses settings controls only on the plugin's own page", () => {
    const page = view([control("row", "Web access", { region: "settings", role: "toggle" })]);
    expect(fuzzTargets(page)).toHaveLength(1);
    page.windows[0].modalTitles = ["Community plugins"];
    expect(fuzzTargets(page)).toHaveLength(0);
  });

  it("uses the controls of the plugin's sub-pages, whose window title is the sub-page's", () => {
    const page = view([control("row", "Read file", { region: "settings", role: "dropdown", options: ["Ask", "Deny"] })]);
    page.windows[0] = { ...page.windows[0]!, modalTitles: ["Agent"], settingsTab: "Agentic Chat" };
    expect(fuzzTargets(page)).toHaveLength(1);
    page.windows[0] = { ...page.windows[0]!, modalTitles: ["General"], settingsTab: "Editor" };
    expect(fuzzTargets(page)).toHaveLength(0);
  });

  it("opens the chat first, and types only into fields", () => {
    const closed = view([], { chat: { ...view([]).chat, open: false } });
    expect(fuzzAction({ observation: closed, tried: new Set(), commands: [], rng: seededRng(1) })).toEqual({ action: "command", id: "agentic-chat:open-chat" });
    const kinds = new Set(plan(5, [control("w0e1", "Search", { role: "input:search" })]).map((action) => action.action));
    expect(kinds.has("type")).toBe(true);
    expect(kinds.has("click")).toBe(false);
  });
});

describe("chaos random user and dropdowns", () => {
  const long = "A long option whose text is cut where the probe stops showing it";

  it("picks only options it can select", () => {
    const dropdown: UiElement = { ref: "w1e2", window: 1, region: "settings", role: "dropdown", label: "Mode", options: ["Safe", "Auto (disabled)"] };
    const observation = view([dropdown]);
    observation.windows = [{ ...observation.windows[0]!, index: 1, modalTitles: ["Agentic Chat"] }];
    const rng = seededRng(3);
    const actions = Array.from({ length: 100 }, () => fuzzAction({ observation, tried: new Set(), commands: [], rng }));
    const picked = actions.flatMap((action) => (action.action === "select" ? [action.option] : []));
    expect(picked.length).toBeGreaterThan(0);
    expect(new Set(picked)).toEqual(new Set(["Safe"]));
  });

  it("finds a long option by the part the probe showed", () => {
    const options = [{ text: "Short", value: "a" }, { text: long, value: "b" }];
    expect(matchSelectOption(options, long.slice(0, 40))).toBe(1);
    expect(matchSelectOption(options, "Sho")).toBe(-1);
  });
});
