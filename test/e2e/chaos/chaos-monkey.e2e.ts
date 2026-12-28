import { existsSync, readFileSync } from "node:fs";
import { copyFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { browser, expect } from "@wdio/globals";
import { after, before, describe, it } from "mocha";
import { monkeyVerdict, redactSecrets, type ChaosCaps, type ChaosPlan } from "../../../scripts/chaos/monkey-core";
import { closeAgenticChatSettings } from "../support/settings-ui";
import { mark, writeMetrics } from "../support/record";
import { runExplorer, type ExplorerOutcome } from "./explorer-driver";
import { fuzzTurns, MCP_STUB_SERVER, seededRng, type Rng } from "../../../scripts/chaos/fuzz";
import { lostKept, startSessions, startState, type StartSession } from "../../../scripts/chaos/start-state";
import { IGNORED_NOTE, IGNORED_SKILL } from "../../../scripts/chaos/oracles";
import { FakeGateway, listenGateway } from "../../support/fake-gateway";
import { EXPERIMENTS } from "../../../src/experiments";
import { startMcpStub } from "../support/mcp-stub";
import { setMcpEnabled } from "../support/mcp-scenario";
import { addProfiles } from "../support/profiles";
import { configurePlugin, installScriptedTurns, openChat, type ScriptedTurn } from "../probe/support/probe-helpers";
import { withHangTimeout } from "../../../scripts/chaos/hang-timeout";

/**
 * Committed live driver for `verify -- explore` (`@app`).
 *
 * The runner writes a plan and starts this spec through the normal e2e
 * transport. This file is stable driver code, not a generated one-off spec:
 * every run uses the same code, and the plan only chooses the mode and the
 * caps. The driver refuses to run without a plan.
 */

type Finding = {
  severity: "S1" | "S2" | "S3" | "S4";
  step: string;
  message: string;
};

type DriverResult = {
  verdict: "PASS" | "FINDINGS" | "INCONCLUSIVE";
  stopReason: string;
  mode: string;
  live: boolean;
  steps: Array<{ id: string; surface: string; status: "passed" | "failed"; detail?: string }>;
  findings: Finding[];
  calls: number;
  tokens: number;
  clock: { startedAt: number; finishedAt: number };
  caps: ChaosCaps;
  explorer?: ExplorerOutcome["explorer"];
  plugin?: ExplorerOutcome["plugin"];
  metrics?: ExplorerOutcome["metrics"];
};

/** Generic answers for a dry replay: the plugin side stays scripted and free. */
function dryReplayTurns(count: number): ScriptedTurn[] {
  return Array.from({ length: count }, (_, index) => ({
    label: `dry-replay-${index + 1}`,
    stopReason: "stop" as const,
    content: [{ type: "text", text: `Dry replay answer ${index + 1}.` }],
  }));
}

const planPath = process.env.AGENTIC_CHAT_CHAOS_PLAN?.trim();
const outDir = process.env.AGENTIC_CHAT_CHAOS_OUT?.trim();
const apiKey = readApiKey();
let plan: ChaosPlan;

/** Every experiment is on in a fuzz run, so its code is reached too. The mode button still starts at Safe. */
async function turnOnExperiments(): Promise<void> {
  await browser.executeObsidian(
    async ({ app }, ids) => {
      const plugin = (app as unknown as { plugins: { plugins: Record<string, { settings: { experiments: Record<string, boolean> }; saveSettings: () => Promise<void> }> } }).plugins.plugins["agentic-chat"];
      for (const id of ids) plugin.settings.experiments[id] = true;
      await plugin.saveSettings();
    },
    EXPERIMENTS.map((experiment) => experiment.id),
  );
}

/** `--mode fuzz`: the offline provider, and how many of its answers still wait. */
let fuzzGateway: { gateway: FakeGateway; close: () => Promise<void> } | undefined;

/** The saved conversations a fuzz run starts with. */
let seeded: StartSession[] = [];

/** Write them before the chat opens, so the newest one is the one that opens. */
async function seedStartSessions(seed: number): Promise<void> {
  const vault = await browser.executeObsidian(({ app }) => app.vault.getName());
  seeded = startSessions(`obsidian-vault:${vault}`, startState(seed).open);
  for (const session of seeded) {
    await browser.executeObsidian(
      async ({ app }, file, text) => {
        const dir = `${app.vault.configDir}/plugins/agentic-chat/sessions`;
        if (!(await app.vault.adapter.exists(dir))) await app.vault.adapter.mkdir(dir);
        await app.vault.adapter.write(`${dir}/${file}`, text);
      },
      session.file,
      session.text,
    );
    // Conversations list by the time they changed.
    await browser.pause(30);
  }
}

/** The kept data of those conversations that is gone, read from disk. */
async function lostStartData(): Promise<string[]> {
  const dir = await sessionDirPath();
  const files = await Promise.all(
    seeded.map(async ({ file }) => {
      const full = path.join(dir, file);
      return existsSync(full) ? { file, text: await readFile(full, "utf8") } : undefined;
    }),
  );
  return lostKept(files.flatMap((entry) => entry ?? []), seeded);
}

/** Add the stub the way "Add MCP server" does: a server from a dropped-in package starts off. */
async function addStubServer(url: string): Promise<void> {
  await browser.executeObsidian(
    async ({ app }, input) => {
      const plugin = (app as unknown as { plugins: { plugins: Record<string, { pluginService: { generateMcpServerPackage(value: { serverName: string; url: string }): Promise<unknown> } }> } }).plugins.plugins["agentic-chat"];
      await plugin.pluginService.generateMcpServerPackage(input);
    },
    { serverName: MCP_STUB_SERVER, url },
  );
}

/** Every tab the strip allows, so what happens at the limit is reached. */
async function fillTabs(): Promise<void> {
  for (let tab = 0; tab < 4; tab += 1) {
    await browser.execute(() => document.querySelector<HTMLElement>('[data-ac="tab-add"]')?.click());
    await browser.pause(150);
  }
}

/** Let a slow answer go on now and then, so turns overlap with other steps. */
function releaseAnswer(rng: Rng): void {
  if (rng() > 0.25) return;
  try {
    fuzzGateway?.gateway.release();
  } catch {
    // No answer waits.
  }
}

function readApiKey(): string | undefined {
  const inline = process.env.AGENTIC_CHAT_API_KEY?.trim();
  if (inline) return inline;
  const file = process.env.AGENTIC_CHAT_API_KEY_FILE?.trim();
  if (!file) return undefined;
  try {
    return readFileSync(file, "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

async function loadPlan(): Promise<ChaosPlan> {
  if (!planPath) throw new Error("AGENTIC_CHAT_CHAOS_PLAN is required; start the run through npm run verify -- explore");
  const raw = JSON.parse(await readFile(planPath, "utf8")) as ChaosPlan;
  if (raw.version !== 1) throw new Error(`unsupported chaos plan version: ${String(raw.version)}`);
  return raw;
}

let result: DriverResult;

// Read once while Obsidian answers; later calls (end-of-run checks, the
// after hook) read only the disk, so a frozen Obsidian cannot block them.
let cachedSessionDir = "";

async function sessionDirPath(): Promise<string> {
  if (cachedSessionDir) return cachedSessionDir;
  cachedSessionDir = await browser.executeObsidian(async ({ app }, pluginId) => {
    const basePath = (app.vault.adapter as unknown as { basePath?: string }).basePath;
    if (!basePath) return "";
    return `${basePath}/${app.vault.configDir}/plugins/${pluginId}/sessions`;
  }, "agentic-chat");
  return cachedSessionDir;
}

/** Parse every session JSONL; throw with the file and line on corruption. */
async function assertSessionsValid(): Promise<{ files: number; lines: number }> {
  const dir = await sessionDirPath();
  if (!dir || !existsSync(dir)) return { files: 0, lines: 0 };
  const files = (await readdir(dir)).filter((name) => name.endsWith(".jsonl"));
  let lines = 0;
  for (const file of files) {
    const text = await readFile(path.join(dir, file), "utf8");
    const rows = text.split(/\r?\n/).filter(Boolean);
    rows.forEach((row, index) => {
      try {
        const entry = JSON.parse(row) as { type?: unknown };
        if (typeof entry.type !== "string") throw new Error("missing type");
      } catch (error) {
        throw new Error(
          `session ${file} line ${index + 1} is not valid JSONL: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
      lines += 1;
    });
  }
  return { files: files.length, lines };
}

let startedAt = Date.now();

describe("chaos monkey live driver", function () {
  this.timeout(900_000);

  before(async function () {
    plan = await loadPlan();
    if (plan.live && !apiKey) throw new Error("live plan needs AGENTIC_CHAT_API_KEY");
    this.timeout(Math.max(60_000, plan.caps.maxSeconds * 1000 + 120_000));
    startedAt = Date.now();
    result = {
      verdict: "INCONCLUSIVE",
      stopReason: "completed",
      mode: plan.mode,
      live: plan.live,
      steps: [],
      findings: [],
      calls: 0,
      tokens: 0,
      clock: { startedAt, finishedAt: startedAt },
      caps: plan.caps,
    };

    if (plan.mode === "fuzz") {
      const gateway = new FakeGateway(fuzzTurns(seededRng(plan.seed), 5_000));
      const served = await listenGateway(gateway);
      fuzzGateway = { gateway, close: served.close };
      await configurePlugin({
        provider: "openai-compatible",
        openaiCompatibleApiKey: "fuzz-key",
        openaiCompatibleBaseUrl: `${served.origin}/v1`,
        openaiCompatibleModel: "fake-model",
        openaiCompatibleApiFormat: "chat-completions",
        approval: { perTool: {} },
        web: { enabled: false },
        ignoredGlobs: `${IGNORED_NOTE.rule}\n${IGNORED_SKILL.rule}`,
        plugins: { folder: ".agentic-plugins", enabled: { "fuzz-pack": true, [IGNORED_SKILL.plugin]: true } },
      });
      await turnOnExperiments();
      const stub = await startMcpStub();
      stub.server.unref();
      await addStubServer(stub.url);
      await setMcpEnabled(true);
      await addProfiles(["work"]);
      await seedStartSessions(plan.seed);
      await openChat();
      if (startState(plan.seed).fullTabs) await fillTabs();
      await mark("chat open");
      return;
    }

    if (!plan.live) await installScriptedTurns(dryReplayTurns(400));
    await configurePlugin({
      provider: plan.live ? "openai-compatible" : "openrouter",
      openrouterApiKey: plan.live ? undefined : "e2e-scripted-key",
      openaiCompatibleApiKey: plan.live ? apiKey : undefined,
      openaiCompatibleBaseUrl: plan.live ? (plan.pluginBaseUrl ?? plan.baseUrl) : undefined,
      openaiCompatibleModel: plan.live ? (plan.pluginModel ?? plan.model) : undefined,
      // A `/responses` endpoint speaks the Responses API (for example Meta).
      openaiCompatibleApiFormat: plan.live && /\/responses\/?$/.test(plan.pluginBaseUrl ?? "") ? "responses" : "chat-completions",
      approval: { perTool: {} },
      web: { enabled: process.env.AGENTIC_CHAT_CHAOS_WEB === "1" },
    });
    await openChat();
    await mark("chat open");
  });

  after(async function () {
    await fuzzGateway?.close();
    if (!result) return;
    result.clock.finishedAt = Date.now();
    result.verdict = monkeyVerdict(result.steps, result.findings.length);

    if (outDir) {
      await mkdir(outDir, { recursive: true });
      await writeFile(path.join(outDir, "driver-result.json"), `${JSON.stringify(redactedResult(result), null, 2)}\n`);
      await writeMetrics({
        mode: plan.mode,
        live: plan.live,
        steps: result.steps.length,
        findings: result.findings.length,
        calls: result.calls,
        estimatedTokens: result.tokens,
        stopReason: result.stopReason,
        verdict: result.verdict,
      });
      await copySessions(outDir).catch(() => undefined);
    }

    try {
      await withHangTimeout(closeAgenticChatSettings(), 15_000, "close settings");
    } catch {
      // Settings may already be closed, or Obsidian stopped answering.
    }
  });

  it("drives the app under the hard caps", async function () {
    this.timeout(Math.max(60_000, plan.caps.maxSeconds * 1000 + 300_000));
    await sessionDirPath(); // fill the cache while Obsidian answers
    const outcome = await runExplorer({
      plan,
      apiKey,
      outDir,
      startedAt,
      sessionDir: sessionDirPath,
      assertSessionsValid,
      ...(plan.mode === "fuzz" ? { tick: releaseAnswer, maxTurnWaitMs: 2_500, lostKept: lostStartData, requests: (from: number) => fuzzGateway?.gateway.chatRequests.slice(from).map((request) => JSON.stringify(request.body)) ?? [] } : {}),
    });
    result.steps = outcome.steps;
    result.findings.push(...outcome.findings.map(({ severity, step, message, source }) => ({ severity, step, message: `[${source}] ${message}` })));
    result.calls = outcome.calls;
    result.tokens = outcome.tokens;
    result.explorer = outcome.explorer;
    result.plugin = outcome.plugin;
    result.metrics = outcome.metrics;
    result.stopReason = outcome.stopReason;
    expect(result.steps.length).toBeGreaterThan(0);
  });
});

/** Keep the machine-readable result free of key material, like the report. */
function redactedResult(value: DriverResult): DriverResult {
  return {
    ...value,
    steps: value.steps.map((step) => ({
      ...step,
      detail: step.detail ? redactSecrets(step.detail, [apiKey]) : undefined,
    })),
    findings: value.findings.map((finding) => ({
      ...finding,
      message: redactSecrets(finding.message, [apiKey]),
    })),
  };
}

async function copySessions(target: string): Promise<void> {
  const sessionDir = await sessionDirPath();
  if (!sessionDir || !existsSync(sessionDir)) return;
  const files = await readdir(sessionDir);
  const destination = path.join(target, "sessions");
  await mkdir(destination, { recursive: true });
  for (const file of files.filter((entry) => entry.endsWith(".jsonl"))) {
    await copyFile(path.join(sessionDir, file), path.join(destination, file));
  }
}
