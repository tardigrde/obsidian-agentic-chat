import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { browser } from "@wdio/globals";
import { before, describe, it } from "mocha";
import { openChat, sendPrompt, transcriptText, waitForIdle } from "../support/chat";
import { readSessionJsonl, snapshotVault } from "../support/scenario";
import { parseSession } from "../../support/scenario-oracles";
import { checkSelfTestCalls, checkSelfTestVault, parseSelfTestReport, sessionCost } from "../../support/self-test-oracle";

/**
 * Live self-test: a real model runs the owner's `self-test` skill (the `vault`
 * area) in the throwaway vault. On request only: it spends real tokens.
 *
 *   AGENTIC_CHAT_API_KEY or AGENTIC_CHAT_API_KEY_FILE   the provider key
 *   AGENTIC_CHAT_SELF_TEST_SKILL_DIR                    the skill's plugin folder, with plugin.json and skills/
 *   AGENTIC_CHAT_BASE_URL, AGENTIC_CHAT_MODEL           optional; OpenRouter and openrouter/auto by default
 *
 * Run: `npm run verify -- live self-test` (mode `live`).
 * The model's own report is a claim. The oracle is the vault diff (only
 * `_self-test/` may change, and clean-up must leave nothing) plus the PASS, FAIL
 * and SKIP rows of its table. Cost comes from the session file.
 * Not run in CI. Only the `vault` area runs: the other areas need a person to
 * answer cards (ask_user, the denial in check 12) or reach the network.
 */

const DEFAULT_BASE_URL = "https://openrouter.ai/api/v1";
const DEFAULT_MODEL = "openrouter/auto";
const PLUGIN_DIR = ".agentic-plugins/self-test";

function readApiKey(): string | undefined {
  const inline = process.env.AGENTIC_CHAT_API_KEY?.trim();
  if (inline) return inline;
  const file = process.env.AGENTIC_CHAT_API_KEY_FILE?.trim();
  return file ? readFileSync(file, "utf8").trim() || undefined : undefined;
}

function skillFiles(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (current: string): void => {
    for (const name of readdirSync(current)) {
      const full = join(current, name);
      if (statSync(full).isDirectory()) walk(full);
      else files[`${PLUGIN_DIR}/${relative(dir, full).split("\\").join("/")}`] = readFileSync(full, "utf8");
    }
  };
  walk(dir);
  return files;
}

async function configureLive(config: { apiKey: string; baseUrl: string; model: string }): Promise<boolean> {
  return await browser.executeObsidian(async ({ app }, live) => {
    const plugin = (app as unknown as {
      plugins?: { plugins?: Record<string, { settings?: Record<string, unknown> & { approval: { perTool: Record<string, string> } } & Record<string, string | boolean>; saveSettings?: () => Promise<void>; setMode?: (mode: string) => boolean }> };
    }).plugins?.plugins?.["agentic-chat"];
    if (!plugin?.settings) return false;
    const settings = plugin.settings;
    settings.provider = "openai-compatible";
    settings.openaiCompatibleApiKey = live.apiKey;
    settings.openaiCompatibleBaseUrl = live.baseUrl;
    settings.openaiCompatibleModel = live.model;
    // The vault area never asks for a recursive delete; YOLO (runtime only, ADR 0017) allows every other write.
    settings.approval.perTool = {};
    await plugin.saveSettings?.();
    plugin.setMode?.("yolo");
    return true;
  }, config);
}

async function writeFiles(files: Record<string, string>): Promise<void> {
  await browser.executeObsidian(async ({ app }, entries) => {
    for (const [path, content] of Object.entries(entries)) {
      const parts = path.split("/");
      for (let i = 1; i < parts.length; i += 1) {
        const folder = parts.slice(0, i).join("/");
        if (!(await app.vault.adapter.exists(folder))) await app.vault.adapter.mkdir(folder);
      }
      await app.vault.adapter.write(path, content);
    }
  }, files);
}

async function removePluginDir(): Promise<void> {
  await browser.executeObsidian(async ({ app }, dir) => {
    if (await app.vault.adapter.exists(dir)) await app.vault.adapter.rmdir(dir, true);
  }, PLUGIN_DIR);
}

describe("agentic-chat live self-test (vault area)", function () {
  this.timeout(10 * 60_000);
  const skillDir = process.env.AGENTIC_CHAT_SELF_TEST_SKILL_DIR?.trim();

  before(async function () {
    const apiKey = readApiKey();
    if (!apiKey || !skillDir || !existsSync(join(skillDir, "plugin.json"))) this.skip();
    const configured = await configureLive({
      apiKey,
      baseUrl: process.env.AGENTIC_CHAT_BASE_URL?.trim() || DEFAULT_BASE_URL,
      model: process.env.AGENTIC_CHAT_MODEL?.trim() || DEFAULT_MODEL,
    });
    if (!configured) throw new Error("agentic-chat plugin not found in the test vault");
    await writeFiles(skillFiles(skillDir as string));
    await openChat();
  });

  it("checks the vault tools with a real model and touches only _self-test/", async function () {
    const before = await snapshotVault();
    await sendPrompt("/skill self-test vault");
    await waitForIdle(8 * 60_000);
    const text = await transcriptText();
    const after = await snapshotVault();
    const session = parseSession(await readSessionJsonl());
    const cost = sessionCost(session);
    await removePluginDir();

    const report = parseSelfTestReport(text);
    const failures = [...checkSelfTestVault(before, after), ...checkSelfTestCalls(session)];
    if (report.pass + report.fail + report.skip === 0) failures.push("the report has no PASS, FAIL, or SKIP rows");
    if (report.fail > 0) failures.push(`the model reported FAIL for checks ${report.failed.join(", ")}`);
    // eslint-disable-next-line no-console -- the lane prints its live result line.
    console.log(`[self-test] mode: live; model: ${process.env.AGENTIC_CHAT_MODEL || DEFAULT_MODEL}; ${report.pass} PASS, ${report.fail} FAIL, ${report.skip} SKIP; cost: $${cost.toFixed(4)}`);
    if (failures.length > 0) throw new Error(`self-test failed:\n- ${failures.join("\n- ")}`);
  });
});
