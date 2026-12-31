import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { $$, browser, expect } from "@wdio/globals";
import { after, describe, it } from "mocha";
import { text, tool, type FakeGateway } from "../../support/fake-gateway";
import { openChat, submitComposer, waitForIdle } from "../support/chat";
import { closeGateway, useGateway } from "../support/wire";

/** What a user waits for, in a real Obsidian. The numbers go to `logs/budgets/speed.json`. */
const NOTES = 5000;
const TURNS = 200;
const RUNS = 5;

const measured: Record<string, number> = {};
const median = (values: number[]) => Math.round([...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]);

describe("speed budgets", () => {
  let gateway: FakeGateway | undefined;

  after(async () => {
    await closeGateway();
    mkdirSync(path.resolve("logs/budgets"), { recursive: true });
    writeFileSync(path.resolve("logs/budgets/speed.json"), JSON.stringify(measured, null, 2));
  });

  it("loads the plugin", async () => {
    const times: number[] = [];
    for (let run = 0; run < RUNS; run += 1) {
      times.push(
        await browser.executeObsidian(async ({ app }) => {
          const plugins = (app as unknown as { plugins: { disablePlugin: (id: string) => Promise<void>; enablePlugin: (id: string) => Promise<void> } }).plugins;
          await plugins.disablePlugin("agentic-chat");
          const from = performance.now();
          await plugins.enablePlugin("agentic-chat");
          return performance.now() - from;
        }),
      );
    }
    measured.plugin_load_ms = median(times);
  });

  it("draws a long chat", async () => {
    await openChat();
    const times: number[] = [];
    for (let run = 0; run < RUNS; run += 1) {
      times.push(
        await browser.executeObsidian(async ({ app }, turns) => {
          const view = app.workspace.getLeavesOfType("agentic-chat-chat-view")[0].view as unknown as {
            containerEl: HTMLElement;
            transcript: { renderTranscript: (messages: unknown[]) => void };
          };
          const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
          const messages = Array.from({ length: turns }, (_unused, turn) => [
            { role: "user", content: [{ type: "text", text: `question ${turn}` }], timestamp: 1 },
            {
              role: "assistant",
              content: [{ type: "text", text: `## Answer ${turn}\n\n- one **bold** item\n- [[a link]]\n\n\`\`\`js\nconst n = ${turn};\n\`\`\`` }],
              stopReason: "stop",
              usage,
              timestamp: 1,
            },
          ]).flat();
          const from = performance.now();
          view.transcript.renderTranscript(messages);
          // Markdown is rendered after the call returns: wait for the code block of every answer.
          for (let drawn = 0; drawn < turns; drawn = view.containerEl.querySelectorAll("pre > code").length) {
            if (performance.now() - from > 60_000) throw new Error(`long chat: ${drawn} of ${turns} code blocks drawn after 60 s`);
            await new Promise((done) => requestAnimationFrame(done));
          }
          return performance.now() - from;
        }, TURNS),
      );
    }
    measured.long_chat_ms = median(times);
  });

  it("searches a large vault", async () => {
    await browser.executeObsidian(async ({ app }, count) => {
      await app.vault.createFolder("budget");
      for (let n = 0; n < count; n += 1) {
        await app.vault.create(`budget/note-${n}.md`, `# Note ${n}\n\n${"filler words in a line\n".repeat(40)}${n % 1000 === 7 ? "needle\n" : ""}`);
      }
    }, NOTES);
    const search = tool("vault_inspect", { action: "search", query: "needle", kind: "content" });
    gateway = await useGateway(Array.from({ length: RUNS }, () => [search, text("Found.")]).flat());
    const times: number[] = [];
    for (let run = 0; run < RUNS; run += 1) {
      const from = Date.now();
      await submitComposer(`find it ${run}`);
      await browser.waitUntil(async () => (await $$('[data-ac="step"][data-ac-state="done"]').length) > run, { timeout: 60_000, interval: 20 });
      times.push(Date.now() - from);
      await waitForIdle(60_000);
    }
    // Every search really found its match, so each time is that of a full search.
    expect(gateway.chatRequests).toHaveLength(2 * RUNS);
    for (let run = 0; run < RUNS; run += 1) {
      const messages = (gateway.chatRequests[2 * run + 1].body as { messages: { role: string }[] }).messages;
      expect(JSON.stringify(messages.filter((message) => message.role === "tool").at(-1))).toContain("note-7.md");
    }
    measured.vault_search_ms = median(times);
  });
});
