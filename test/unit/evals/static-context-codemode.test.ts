import { readFileSync } from "node:fs";
import { getCurrentSystemPrompt, getCurrentTools, type Context, type Tool } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { replayTextTurn } from "../../../src/agent/replay-stream";
import { TOOL_SCHEMA_CHARS_PER_TOKEN } from "../../../src/agent/tool-schema-tokens";
import { RUN_SCRIPT_DESCRIPTION, SCRIPTS_PROMPT_SECTION } from "../../../src/codemode/prompt";
import { VaultInspectParameters } from "../../../src/tools/vault-tool-definitions";
import { runAgentReplay } from "../../helpers/agent-replay";

/**
 * The codemode experiment and the default request (PLAN 6.2, I-9). Node has no
 * Web Worker, so the device check is replaced; `device.available` says what it answers.
 */
const device = vi.hoisted(() => ({ available: true }));
vi.mock("../../../src/codemode/availability", () => ({
  codemodeAvailability: () => (device.available ? { available: true } : { available: false, reason: "no worker." }),
  missingEngineGlobals: () => [],
}));

const MAX_SECTION_TOKENS = 160;
/** 500 while scripts could only read; the six tools that plan changes took 60 more. */
const MAX_DESCRIPTION_TOKENS = 560;

async function firstRequest(experiments: Record<string, boolean>): Promise<{ systemPrompt: string; tools: Tool[] }> {
  let first: Context | undefined;
  await runAgentReplay({
    prompt: "How many notes per tag are in Projects?",
    settings: { experiments },
    onRequest: (context) => {
      first ??= context as Context;
    },
    turns: [replayTextTurn("ok")],
  });
  if (!first) throw new Error("the agent sent no request");
  return { systemPrompt: getCurrentSystemPrompt(first.messages), tools: getCurrentTools(first.messages) };
}

const tokens = (text: string): number => Math.ceil(text.length / TOOL_SCHEMA_CHARS_PER_TOKEN);

describe("the codemode experiment in the request", () => {
  it("sends the same prompt and tools as the default when it is off, or on but unavailable", async () => {
    device.available = true;
    const off = await firstRequest({});
    device.available = false;
    const unavailable = await firstRequest({ codemode: true });
    device.available = true;

    expect(off.tools.map((tool) => tool.name)).not.toContain("run_script");
    expect(off.systemPrompt).not.toContain("run_script");
    expect(JSON.stringify(unavailable)).toBe(JSON.stringify(off));
  });

  it("adds only the tool and the prompt section when it is on", async () => {
    device.available = true;
    const off = await firstRequest({});
    const on = await firstRequest({ codemode: true });

    expect(on.tools.find((tool) => tool.name === "run_script")?.description).toBe(RUN_SCRIPT_DESCRIPTION);
    expect(JSON.stringify(on.tools.filter((tool) => tool.name !== "run_script"))).toBe(JSON.stringify(off.tools));
    expect(on.systemPrompt).toContain(SCRIPTS_PROMPT_SECTION);
    expect(on.systemPrompt.replace(`\n\n${SCRIPTS_PROMPT_SECTION}`, "")).toBe(off.systemPrompt);
  });

  it("keeps both texts inside their budgets", () => {
    expect(tokens(SCRIPTS_PROMPT_SECTION)).toBeLessThanOrEqual(MAX_SECTION_TOKENS);
    expect(tokens(RUN_SCRIPT_DESCRIPTION)).toBeLessThanOrEqual(MAX_DESCRIPTION_TOKENS);
  });

  it("offers scripts for calculation, not only for tool calls, and shows where a result keeps its values", () => {
    expect(SCRIPTS_PROMPT_SECTION).toMatch(/calculator[\s\S]*not your head[\s\S]*Let the script read the data/);
    expect(RUN_SCRIPT_DESCRIPTION.split("\n")[0]).toMatch(/calculate/);
    // Shorter wordings of these two rules made the model forget a tool or read `result.content` in the evals.
    expect(RUN_SCRIPT_DESCRIPTION).toMatch(/\nDeclare each tool it calls in [\s\S]*take values from data:\n/);
  });

  it("shows an example that no orchestration eval case asks for", () => {
    // The model copies the example. A case with the same task then measures the example, not the feature.
    const suite = JSON.parse(readFileSync("test/evals/tool-use/orchestration.eval.json", "utf8")) as { cases: Array<{ id: string; prompt: string }> };
    const start = RUN_SCRIPT_DESCRIPTION.indexOf("Example");
    expect(start).toBeGreaterThan(0);
    const example = RUN_SCRIPT_DESCRIPTION.slice(start);
    const fields = [["tags", /\btags?\b/i], ["status", /\bstatus\b/i], ["unresolved", /does not exist/i], ["split", /\bwords\b/i]] as const;
    expect(suite.cases.length).toBeGreaterThan(0);
    for (const [field, asks] of fields) {
      if (suite.cases.some((entry) => asks.test(entry.prompt))) expect(example, field).not.toContain(field);
    }
  });

  it("writes the example with the real vault_inspect arguments", () => {
    const actions = ((VaultInspectParameters.properties.action as { description?: string }).description ?? "").split("|");
    const keys = new Set(Object.keys(VaultInspectParameters.properties));
    const calls = [...RUN_SCRIPT_DESCRIPTION.matchAll(/tools\.vault_inspect\(\{([^}]*)\}\)/g)].map((match) => match[1] ?? "");
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      const action = /action: "([a-z_]+)"/.exec(call)?.[1];
      expect(actions, call).toContain(action);
      for (const key of call.split(",").map((part) => part.trim().split(":")[0]?.trim() ?? "")) expect(keys, call).toContain(key);
    }
  });
});
