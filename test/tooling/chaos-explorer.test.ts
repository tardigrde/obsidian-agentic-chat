import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BUILTIN_CHARTERS,
  SEVERITY_SCALE,
  actionRef,
  capOptions,
  textKeys,
  extractJsonObject,
  followUpStillFits,
  freeWindowIndex,
  needsThought,
  vaultSummary,
  explorerSystemPrompt,
  explorerUserPrompt,
  formatObservation,
  matchSelectOption,
  parseExplorerDecision,
  parseKeyChord,
  resolveReplayRef,
  drawAt,
  scheduledStep,
  shouldBlockFallbackClick,
  summarizeDecision,
  sumSessionUsage,
  type Observation,
  type UiElement,
} from "../../scripts/chaos/explorer-core";
import { chatComplete, parseChatResponse } from "../../scripts/chaos/explorer-llm";
import { minerSystemPrompt } from "../../scripts/chaos/miner-core";
import {
  CHAOS_MODEL,
  ChaosGuardError,
  DEFAULT_EXPLORE_CAPS,
  DEFAULT_FUZZ_CAPS,
  assertChaosModel,
  replayDefaults,
  selectMode,
} from "../../scripts/chaos/monkey-core";

const elements: UiElement[] = [
  { ref: "w0e1", window: 0, region: "chat", role: "button", label: "Send" },
  { ref: "w0e2", window: 0, region: "chat", role: "textarea", label: "Ask about your vault", value: "hi" },
  { ref: "w1e1", window: 1, region: "settings", role: "toggle", label: "Enable MCP", checked: false },
  { ref: "w1e2", window: 1, region: "settings", role: "dropdown", label: "Permission mode", value: "safe", options: ["Safe", "YOLO"] },
];

function observation(): Observation {
  return {
    step: 3,
    windows: [
      { index: 0, title: "vault - Obsidian", modalTitles: [], notices: ["Saved"], elements: elements.slice(0, 2), hidden: 4 },
      {
        index: 1,
        title: "Settings",
        modalTitles: [],
        notices: [],
        elements: elements.slice(2),
        hidden: 0,
        mcpRows: ['gh connected · 0 tools · last test failed: HTTP 401'],
        settingsNotes: ['Enter a value from 1 to 100.'],
      },
    ],
    chat: {
      open: true,
      running: false,
      composer: "hi",
      errorPanels: 0,
      approvalOpen: false,
      overflowX: false,
      lastMessages: [{ role: "assistant", text: "Hello" }],
    },
    vaultFiles: ["Welcome.md"],
    errors: ["w0 uncaught: boom"],
    signals: ["protected settings were changed and restored: openaiCompatibleModel"],
    budget: { stepsLeft: 10, secondsLeft: 100, tokensLeft: 5000 },
  };
}

describe("chaos model lock", () => {
  it("accepts DeepSeek V4.1 Flash ids and refuses other models", () => {
    expect(assertChaosModel(CHAOS_MODEL)).toBe(CHAOS_MODEL);
    expect(assertChaosModel("deepseek/deepseek-v4.1-flash-1017")).toBe("deepseek/deepseek-v4.1-flash-1017");
    for (const model of ["moonshotai/kimi-k2.6", "openrouter/auto", "deepseek/deepseek-v4-pro", "deepseek-v4.1-flash-max"]) {
      expect(() => assertChaosModel(model)).toThrow(ChaosGuardError);
    }
    expect(assertChaosModel("moonshotai/kimi-k2.6", true)).toBe("moonshotai/kimi-k2.6");
  });
});

describe("chaos explore mode and caps", () => {
  it("selects explore without a target and refuses a target", () => {
    expect(selectMode("explore", undefined)).toEqual({ mode: "explore" });
    expect(() => selectMode("explore", "settings")).toThrow(ChaosGuardError);
  });

  it("defaults explore to an open-ended budget", () => {
    expect(DEFAULT_EXPLORE_CAPS).toEqual({ maxSteps: 600, maxSeconds: 3600, maxCalls: 1200, maxTokens: 12_000_000 });
  });

});

describe("explorer decision parsing", () => {
  it("parses a fenced JSON reply with the shared fields", () => {
    const parsed = parseExplorerDecision(
      'Sure.\n```json\n{"thought":"try send","previous":"surprising","surprise":"no reply","expect":"an answer","action":"click","ref":"w0e1"}\n```',
    );
    expect(parsed).toEqual({
      ok: true,
      decision: {
        action: "click",
        ref: "w0e1",
        thought: "try send",
        expect: "an answer",
        previous: "surprising",
        surprise: "no reply",
        memory: undefined,
      },
    });
  });

  it("clamps waits, defaults send to wait, and normalizes report severity", () => {
    const wait = parseExplorerDecision('{"action":"wait","seconds":500}');
    expect(wait.ok && wait.decision.action === "wait" && wait.decision.seconds).toBe(30);
    const send = parseExplorerDecision('{"action":"send","text":"hi"}');
    expect(send.ok && send.decision.action === "send" && send.decision.wait).toBe(true);
    const report = parseExplorerDecision('{"action":"report","severity":"s9","title":"t","detail":"d"}');
    expect(report.ok && report.decision.action === "report" && report.decision.severity).toBe("S3");
  });

  it("rejects bad refs, unknown actions, and non-JSON replies with a reason", () => {
    expect(parseExplorerDecision('{"action":"click","ref":"button 3"}')).toMatchObject({ ok: false, error: expect.stringContaining("w0e12") });
    expect(parseExplorerDecision('{"action":"fly"}')).toMatchObject({ ok: false, error: expect.stringContaining("unknown action") });
    expect(parseExplorerDecision("I will click send")).toEqual({ ok: false, error: "reply had no JSON object" });
  });

  it("parses a select decision and rejects a missing or empty option and a missing ref", () => {
    expect(parseExplorerDecision('{"action":"select","ref":"w0e5","option":"YOLO"}')).toMatchObject({
      ok: true,
      decision: { action: "select", ref: "w0e5", option: "YOLO" },
    });
    expect(parseExplorerDecision('{"action":"select","ref":"w0e5"}')).toMatchObject({ ok: false, error: expect.stringContaining("option") });
    expect(parseExplorerDecision('{"action":"select","ref":"w0e5","option":"   "}')).toMatchObject({ ok: false, error: expect.stringContaining("option") });
    expect(parseExplorerDecision('{"action":"select","option":"YOLO"}')).toMatchObject({ ok: false, error: expect.stringContaining("ref") });
  });

  it("extracts the first balanced object even with braces inside strings", () => {
    expect(extractJsonObject('x {"a":"}{","b":{"c":1}} y')).toBe('{"a":"}{","b":{"c":1}}');
  });
});

describe("explorer view and prompt", () => {
  it("renders windows, regions, flags, errors, and signals", () => {
    const text = formatObservation(observation());
    expect(text).toContain('w0e2 textarea "Ask about your vault" value="hi"');
    expect(text).toContain('w1e1 toggle "Enable MCP" off');
    expect(text).toContain('w1e2 dropdown "Permission mode" value="safe" options=[Safe|YOLO]');
    expect(text).toContain("WINDOW 1 \"Settings\"");
    expect(text).toContain('mcp rows: "gh connected · 0 tools · last test failed: HTTP 401"');
    expect(text).toContain('settings notes: "Enter a value from 1 to 100."');
    expect(text).toContain("! w0 uncaught: boom");
    expect(text).toContain("(+4 more elements not shown");
    expect(text).toContain("protected settings were changed and restored");
  });

  it("puts charter, memory, history, and the rejection reason in the user prompt", () => {
    const prompt = explorerUserPrompt({
      charter: BUILTIN_CHARTERS.broad,
      memory: "settings done",
      history: [{ step: 2, summary: "click Send", outcome: "clicked" }],
      observation: observation(),
      lastError: "unknown action",
    });
    expect(prompt).toContain("CHARTER");
    expect(prompt).toContain("settings done");
    expect(prompt).toContain("#2 click Send -> clicked");
    expect(prompt).toContain("YOUR LAST REPLY WAS REJECTED: unknown action");
  });

  it("tells the explorer to lead with the visible symptom and rank by user impact", () => {
    const system = explorerSystemPrompt([]);
    expect(system).toMatch(/what the user sees/i);
    expect(system).toMatch(/data loss/i);
    expect(system).toMatch(/surface/i);
  });

  it("gives the explorer and the miner one severity scale", () => {
    expect(SEVERITY_SCALE).toMatch(/S1 .*data loss/);
    expect(explorerSystemPrompt([])).toContain(SEVERITY_SCALE);
    expect(minerSystemPrompt()).toContain(SEVERITY_SCALE);
    // One definition only: the old inline scale on the report action is gone.
    expect(explorerSystemPrompt([]).split("S4 cosmetic").length).toBe(2);
  });

  it("offers no scripted scenario, and forbids protected settings in the system prompt", () => {
    const system = explorerSystemPrompt(["agentic-chat:open-chat"]);
    expect(system).not.toContain('"action":"scenario"');
    expect(parseExplorerDecision('{"action":"scenario","name":"queue"}').ok).toBe(false);
    expect(system).toContain("agentic-chat:open-chat");
    expect(system).toContain('"action":"select"');
    expect(system).toMatch(/Do not change the provider, model, base URL, or API key/);
  });

  it("summarizes a decision with the target label", () => {
    expect(summarizeDecision({ action: "click", ref: "w0e1" }, elements)).toBe('click button "Send" (chat, w0)');
    expect(summarizeDecision({ action: "select", ref: "w1e2", option: "YOLO" }, elements)).toBe(
      'select "YOLO" in dropdown "Permission mode" (settings, w1)',
    );
    expect(summarizeDecision({ action: "send", text: "hello", wait: false })).toBe('send "hello" (no wait)');
  });

  it("treats select as a ref-based action", () => {
    expect(actionRef({ action: "select", ref: "w0e5", option: "YOLO" })).toBe("w0e5");
  });

  it("matches a select option by text, then value", () => {
    const options = [
      { text: "Safe", value: "safe" },
      { text: "YOLO", value: "yolo" },
      { text: "Read only", value: "readonly" },
    ];
    expect(matchSelectOption(options, "YOLO")).toBe(1);
    expect(matchSelectOption(options, "  yolo  ")).toBe(1);
    expect(matchSelectOption(options, "readonly")).toBe(2);
    expect(matchSelectOption(options, "Nope")).toBe(-1);
  });

  it("picks a long option by its shown start only when one option has it", () => {
    const shared = "Anthropic Claude with a very long name, ";
    const options = [{ text: `${shared}first`, value: "a" }, { text: `${shared}second`, value: "b" }, { text: "A different option whose name is also long enough", value: "c" }];
    expect(matchSelectOption(options, shared.slice(0, 40))).toBe(-1);
    expect(matchSelectOption(options, "A different option whose name is also long enough".slice(0, 40))).toBe(2);
  });

  it("never matches a disabled option", () => {
    // Witness: the driver used to set node.value to a disabled option, which a
    // real user cannot pick.
    const options = [
      { text: "Safe", value: "safe" },
      { text: "YOLO", value: "yolo", disabled: true },
      { text: "Read only", value: "readonly", disabled: false },
    ];
    expect(matchSelectOption(options, "YOLO")).toBe(-1);
    expect(matchSelectOption(options, "yolo")).toBe(-1);
    expect(matchSelectOption(options, "Safe")).toBe(0);
    expect(matchSelectOption(options, "readonly")).toBe(2);
  });
});

describe("explorer modal guard", () => {
  it("blocks the JS click fallback only when a modal covers an outside target", () => {
    // Witness: in replay-targeted-2 the fallback clicked through a modal
    // backdrop and stacked four Conversations modals.
    expect(shouldBlockFallbackClick({ modalOpen: true, targetInModal: false })).toBe(true);
    expect(shouldBlockFallbackClick({ modalOpen: true, targetInModal: true })).toBe(false);
    expect(shouldBlockFallbackClick({ modalOpen: false, targetInModal: false })).toBe(false);
    expect(shouldBlockFallbackClick({ modalOpen: false, targetInModal: true })).toBe(false);
  });
});

describe("explorer replay and keys", () => {
  it("finds a recorded target again by window, role, and label", () => {
    const fresh: UiElement[] = [
      { ref: "w0e7", window: 0, region: "chat", role: "button", label: "Send" },
      { ref: "w1e3", window: 1, region: "settings", role: "toggle", label: "Enable MCP" },
    ];
    expect(resolveReplayRef({ window: 0, region: "chat", role: "button", label: "Send" }, fresh)).toBe("w0e7");
    expect(resolveReplayRef({ window: 1, region: "other", role: "div", label: "Enable MCP" }, fresh)).toBe("w1e3");
    expect(resolveReplayRef({ window: 0, region: "chat", role: "button", label: "Gone" }, fresh)).toBeUndefined();
  });

  it("maps key chords to WebDriver names", () => {
    expect(parseKeyChord("Mod+Shift+P", "linux")).toEqual(["Control", "Shift", "p"]);
    expect(parseKeyChord("Mod+P", "darwin")).toEqual(["Meta", "p"]);
    expect(parseKeyChord("Esc")).toEqual(["Escape"]);
    expect(() => parseKeyChord("Hyper+X")).toThrow(/unknown key/);
  });
});

describe("explorer usage accounting", () => {
  it("sums real tokens and cost from assistant messages and lists the models", () => {
    const line = (model: string, tokens: number, cost: number): string =>
      JSON.stringify({ type: "message", message: { role: "assistant", model, usage: { totalTokens: tokens, cost: { total: cost } } } });
    const usage = sumSessionUsage([
      [line("deepseek/deepseek-v4.1-flash", 100, 0.001), JSON.stringify({ type: "message", message: { role: "user" } }), "not json"].join("\n"),
      line("deepseek/deepseek-v4.1-flash", 50, 0.0005),
    ]);
    expect(usage).toEqual({ tokens: 150, cost: 0.0015, assistantMessages: 2, models: ["deepseek/deepseek-v4.1-flash"] });
  });

  it("reads OpenRouter usage and cost from a chat response", () => {
    const reply = parseChatResponse(
      { model: "deepseek/deepseek-v4.1-flash", choices: [{ message: { content: "{}" } }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: 0.0002 } },
      "fallback",
    );
    expect(reply).toEqual({
      text: "{}",
      model: "deepseek/deepseek-v4.1-flash",
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15, cost: 0.0002 },
    });
    expect(() => parseChatResponse({ error: { message: "no credits" } }, "m")).toThrow(/no credits/);
    const cut = parseChatResponse({ choices: [{ message: { content: "{" }, finish_reason: "length" }] }, "m");
    expect(cut.finishReason).toBe("length");
  });
});

describe("explorer loop guard", () => {
  it("warns at three recent failures of one action and skips at five, even with steps in between", async () => {
    const { loopVerdict } = await import("../../scripts/chaos/explorer-core");
    const fail = (step: number) => ({ step, summary: 'type "x" into input', outcome: "failed: gone" });
    const other = (step: number) => ({ step, summary: "click Rename", outcome: "clicked" });
    expect(loopVerdict('type "x" into input', [fail(1), other(2), fail(3)])).toEqual({ action: "run" });
    expect(loopVerdict('type "x" into input', [fail(1), other(2), fail(3), other(4), fail(5)]).action).toBe("warn");
    const five = [fail(1), other(2), fail(3), other(4), fail(5), other(6), fail(7), other(8), fail(9)];
    expect(loopVerdict('type "x" into input', five).action).toBe("skip");
    expect(loopVerdict("click Rename", five)).toEqual({ action: "run" });
  });
});

describe("explorer text and option helpers (#494)", () => {
  it("types an emoji as one key, and an empty text as Backspace", () => {
    expect(textKeys("a😀b")).toEqual(["a", "😀", "b"]);
    expect(textKeys("")).toEqual(["Backspace"]);
  });

  it("says how many select options it left out", () => {
    const many = Array.from({ length: 15 }, (_, index) => `option ${index}`);
    expect(capOptions(many)).toEqual([...many.slice(0, 12), "(+3 more)"]);
    expect(capOptions(many.slice(0, 12))).toEqual(many.slice(0, 12));
  });
});

describe("chaos follow-up actions", () => {
  const plan = (then: unknown): unknown => {
    const parsed = parseExplorerDecision(JSON.stringify({ action: "click", ref: "w0e1", then }));
    return parsed.ok ? parsed.decision.followUps : parsed.error;
  };

  it("keeps the plan up to the first action that does not parse, and at most five", () => {
    const wait = { action: "wait", seconds: 1 };
    expect(plan([wait, { action: "click" }, wait])).toEqual([wait]);
    expect(plan(Array(9).fill(wait))).toHaveLength(5);
    expect(plan([wait, { action: "done", summary: "x" }, wait])).toEqual([wait]);
    // A finding is reported after looking, never as part of a plan.
    const report = { action: "report", severity: "S2", title: "Stop does nothing", detail: "planned" };
    expect(plan([wait, report, wait])).toEqual([wait]);
    const first = parseExplorerDecision(JSON.stringify({ ...report, then: [wait] }));
    expect(first.ok && first.decision.followUps).toBeUndefined();
    expect(plan("nonsense")).toBeUndefined();
  });

  it("stops a plan when the last step failed, a check spoke, a card opened, or the control changed", () => {
    const calm = { failed: false, alarms: 0, approvalOpened: false };
    const click = { action: "click", ref: "w0e1" } as const;
    expect(followUpStillFits(click, elements[0], elements, calm)).toBe(true);
    expect(followUpStillFits({ action: "wait", seconds: 1 }, undefined, elements, calm)).toBe(true);
    for (const bad of [{ failed: true }, { alarms: 1 }, { approvalOpened: true }]) expect(followUpStillFits(click, elements[0], elements, { ...calm, ...bad })).toBe(false);
    expect(followUpStillFits(click, elements[0], [], calm)).toBe(false);
    expect(followUpStillFits(click, elements[0], [{ ...elements[0], label: "Stop" }], calm)).toBe(false);
    expect(followUpStillFits(click, elements[0], [{ ...elements[0], disabled: true }], calm)).toBe(false);
  });

  it("does not type on when a text field opened that the reply never saw", () => {
    const state = { failed: false, alarms: 0, approvalOpened: false, newField: true };
    expect(followUpStillFits({ action: "type", ref: "w0e2", text: "x", submit: false }, elements[1], elements, state)).toBe(false);
    expect(followUpStillFits({ action: "key", keys: "Enter" }, undefined, elements, state)).toBe(false);
    expect(followUpStillFits({ action: "click", ref: "w0e1" }, elements[0], elements, state)).toBe(true);
  });

  it("thinks at the start, after something odd, and once in a while", () => {
    const calm = { call: 3, surprising: false, failed: false, alarms: 0 };
    expect(needsThought(calm)).toBe(false);
    for (const odd of [{ call: 0 }, { call: 8 }, { surprising: true }, { failed: true }, { alarms: 1 }]) expect(needsThought({ ...calm, ...odd })).toBe(true);
  });

  it("limits a fuzz burst", () => {
    expect(parseExplorerDecision('{"action":"fuzz","steps":999}')).toMatchObject({ ok: true, decision: { action: "fuzz", steps: 25 } });
  });
});

describe("chaos view details", () => {
  it("shows what is untried, covered, focused, and what came and went", () => {
    const view = observation();
    view.notTried = ["/compact", "settings: Tools"];
    view.chat.mode = "Safe";
    Object.assign(view.windows[0], { seen: ["Copied"], focus: "Ask about your vault" });
    view.windows[0].elements = [{ ...elements[0], untried: true }, { ...elements[1], behind: true }];
    const text = formatObservation(view);
    for (const part of ["NOT TRIED YET /compact, settings: Tools", "MODE Safe", 'came and went: "Copied"', "keyboard focus: Ask about your vault", "(behind the dialog)"]) expect(text).toContain(part);
    expect(text).toMatch(/w0e1 .*\*/);
  });

  it("says when the agent waits for an answer", () => {
    const view = observation();
    expect(formatObservation(view)).not.toContain("questionOpen");
    view.chat.questionOpen = true;
    expect(formatObservation(view)).toContain("questionOpen=true");
  });

  it("tells the explorer what this run already reported", () => {
    const prompt = explorerUserPrompt({ charter: "c", memory: "", history: [], observation: observation(), reported: ["Stop does nothing"] });
    expect(prompt).toContain("ALREADY REPORTED (do not repeat)\n- Stop does nothing");
  });

  it("folds a folder with many notes into one entry", () => {
    const many = Array.from({ length: 9 }, (_, index) => `Log/${index}.md`);
    expect(vaultSummary(["Welcome.md", "Notes/a.md", ...many])).toEqual(["Log/ (9 notes)", "Notes/a.md", "Welcome.md"]);
  });

  it("gives a new window the lowest free number", () => {
    expect([freeWindowIndex([0]), freeWindowIndex([0, 1, 3]), freeWindowIndex([0, 2])]).toEqual([1, 2, 1]);
  });
});

describe("chaos fuzz mode", () => {
  it("is a mode of its own and pays for no tokens", () => {
    expect(selectMode("fuzz", undefined)).toEqual({ mode: "fuzz" });
    expect(DEFAULT_FUZZ_CAPS.maxTokens).toBe(0);
  });
});

describe("chaos explorer request", () => {
  afterEach(() => vi.unstubAllGlobals());

  async function payload(baseUrl: string, thinking?: false | "low"): Promise<Record<string, unknown>> {
    let body = "";
    vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
      body = init.body;
      return new Response(JSON.stringify({ choices: [{ message: { content: "{}" } }] }), { status: 200 });
    });
    await chatComplete({ baseUrl, apiKey: "k", model: CHAOS_MODEL, messages: [{ role: "user", content: "hi" }], thinking });
    return JSON.parse(body) as Record<string, unknown>;
  }

  it("asks OpenRouter for a fast host and, for easy steps, no reasoning", async () => {
    expect(await payload("https://openrouter.ai/api/v1", false)).toMatchObject({ reasoning: { enabled: false }, provider: { sort: "throughput" } });
    expect(await payload("https://openrouter.ai/api/v1", "low")).toMatchObject({ reasoning: { effort: "low" } });
    expect(await payload("https://openrouter.ai/api/v1")).not.toHaveProperty("reasoning");
  });

  it("sends neither field to another gateway", async () => {
    const other = await payload("https://gateway.example/v1", false);
    expect(other).not.toHaveProperty("reasoning");
    expect(other).not.toHaveProperty("provider");
  });
});

describe("chaos replay", () => {
  it("finds a control whose label differs only in numbers, when there is just one", () => {
    const row = (ref: string, label: string): UiElement => ({ ref, window: 0, region: "modal", role: "button", label });
    const target = { window: 0, region: "modal", role: "button", label: "@Welcome 9 messages · 8:29" } as const;
    expect(resolveReplayRef(target, [row("w0e4", "@Welcome 11 messages · 9:02")])).toBe("w0e4");
    expect(resolveReplayRef(target, [row("w0e4", "@Welcome 11 messages · 9:02"), row("w0e5", "@Welcome 2 messages · 7:00")])).toBeUndefined();
  });

  it("takes the control on top when a covered one looks the same", () => {
    const close = (ref: string, behind: boolean): UiElement => ({ ref, window: 0, region: "modal", role: "div", label: "Close", behind });
    expect(resolveReplayRef({ window: 0, region: "modal", role: "div", label: "Close" }, [close("w0e1", true), close("w0e2", false)])).toBe("w0e2");
  });

  it("takes mode and seed from the run it repeats", () => {
    expect(replayDefaults('{"mode":"fuzz","seed":11}')).toEqual({ mode: "fuzz", seed: 11 });
    expect(replayDefaults('{"mode":"explore","seed":3}')).toEqual({ seed: 3 });
    expect(replayDefaults("not json")).toEqual({});
  });
});

describe("the schedule of a replay", () => {
  it("keeps the step numbers of the run it repeats, so a shortened one still checks after the same actions", () => {
    const shortened = [{ step: 3 }, { step: 90 }, { step: 159 }];
    expect([1, 2, 3].map((step) => scheduledStep(shortened, step))).toEqual([3, 90, 159]);
    expect(scheduledStep(undefined, 7)).toBe(7);
    expect(scheduledStep(shortened, 4)).toBe(4);
  });

  it("gives each step the draw it had in the whole run", () => {
    const counting = (): (() => number) => {
      let calls = 0;
      return () => (calls += 1);
    };
    const whole = drawAt(counting());
    expect([1, 2, 3, 4].map(whole)).toEqual([1, 2, 3, 4]);
    const shortened = drawAt(counting());
    expect([3, 90].map(shortened)).toEqual([3, 90]);
  });
});
