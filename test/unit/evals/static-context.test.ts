import { getCurrentSystemPrompt, getCurrentTools, type Context, type Tool } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { replayTextTurn } from "../../../src/agent/replay-stream";
import { estimateToolDefinitionTokens } from "../../../src/agent/tool-schema-tokens";
import { BUILTIN_TOOL_NAMES } from "../../../src/tools/tool-contracts";
import { runAgentReplay } from "../../helpers/agent-replay";

/**
 * The static context check (#393 T20). It was the "static.default-context"
 * case of the agentic eval runner; it needs no model, so it is a unit test.
 * It reads the first request the agent sends with default settings, the same
 * system prompt and tool list a provider gets.
 */

/**
 * Tool budget: about 10% headroom over the 2026-11-18 number (1,675 tokens).
 * Prompt budget: about 5% over 4,683 chars (2026-12-07, after #541 moved the
 * per-tool advice into the tool descriptions). The earlier 4,295 was measured
 * with a mock YAML parser that read two built-in skills' folded descriptions
 * (`>-`) as the text ">-"; the mock now parses like Obsidian.
 * Tool advice goes in a description.
 * 4,900 became 5,290 on 2026-12-24 (#768). `diagnostics` adds one line of 93
 * chars to the "Deferred tools" section. This harness has no artifact store, so
 * it had no such section before; it now counts all 390 chars, which the app
 * already sent for `import_document`. The headroom is the same.
 */
const MAX_TOOL_SCHEMA_TOKENS = 1850;
const MAX_SYSTEM_PROMPT_CHARS = 5290;

const PROMPT_PHRASES = [
  "progress text alone ends the turn",
  "Context hygiene",
  "Do not re-read",
  "treat it as a denied action",
  // Pinned again after #396 deleted their old prose tests.
  "ignore-listed",
  "path-only reference",
  "`self-knowledge` skill",
];

async function firstRequest(): Promise<{ systemPrompt: string; tools: Tool[] }> {
  let first: Context | undefined;
  await runAgentReplay({
    prompt: "Build a concise DevOps knowledge base from the vault and keep context/tool use efficient.",
    onRequest: (context) => {
      first ??= context as Context;
    },
    turns: [replayTextTurn("ok")],
  });
  if (!first) throw new Error("the agent sent no request");
  return { systemPrompt: getCurrentSystemPrompt(first.messages), tools: getCurrentTools(first.messages) };
}

function mentions(text: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^A-Za-z0-9_-])${escaped}($|[^A-Za-z0-9_-])`, "i").test(text);
}

function tool(tools: Tool[], name: string): Tool {
  const found = tools.find((entry) => entry.name === name);
  if (!found) throw new Error(`${name} is not on the default tool surface`);
  return found;
}

describe("static context of the default request", () => {
  it("keeps the context-hygiene and denied-action phrases in the system prompt", async () => {
    const { systemPrompt } = await firstRequest();
    for (const phrase of PROMPT_PHRASES) expect(systemPrompt, phrase).toContain(phrase);
  });

  it("names no vault tool in the system prompt that the request does not register", async () => {
    const { systemPrompt, tools } = await firstRequest();
    const registered = new Set(tools.map((entry) => entry.name));
    const unavailable = BUILTIN_TOOL_NAMES.filter((name) => !registered.has(name) && mentions(systemPrompt, name));
    expect(unavailable).toEqual([]);
  });

  it("registers every built-in vault tool and the steering words in their descriptions", async () => {
    const { tools } = await firstRequest();
    for (const name of BUILTIN_TOOL_NAMES) tool(tools, name);
    expect(JSON.stringify(tool(tools, "edit").parameters)).toContain("exactly once");
    expect(tool(tools, "write").description).toContain("frontmatter");
    // Moved from the system prompt (#541): the advice leaves with the tool.
    expect(tool(tools, "read").description).toContain("offset/limit");
  });

  it("keeps the whole tool surface and the system prompt inside their budgets", async () => {
    const { systemPrompt, tools } = await firstRequest();
    expect(estimateToolDefinitionTokens(tools)).toBeLessThanOrEqual(MAX_TOOL_SCHEMA_TOKENS);
    expect(systemPrompt.length).toBeLessThanOrEqual(MAX_SYSTEM_PROMPT_CHARS);
  });
});
