import { $, $$, browser } from "@wdio/globals";
import { before, describe, it } from "mocha";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import {
  addChildUsage,
  BudgetTracker,
  childrenFromSession,
  childToolCallsFromTimeline,
  splitSessionTurns,
  type ObservedChild,
  type ObservedRun,
  type RunUsage,
  type ToolUseCase,
} from "../../../scripts/eval/tool-use-core";
import {
  EVAL_TEMPERATURE,
  MCP_FIXTURE_RESET_PATH,
  emptyObservation,
  type PlannedRun,
  type RunRecord,
  type ToolUsePlan,
} from "../../../scripts/eval/tool-use-plan";
import { EVAL_MCP_PACKAGES } from "../../../scripts/eval/eval-mcp-packages";
import { writeExternalFiles } from "../../../scripts/eval/filesystem-mcp";
import { driveRuns } from "../../../scripts/eval/run-loop";
import type { McpServerSettings } from "../../../src/mcp/settings";
import { anyTurnInFlight, sendPrompt } from "../dogfood/dogfood-helpers";
import { allowApproval, denyApproval, lastApprovalOutcome, openChat, PENDING_APPROVAL } from "../support/chat";
import { waitForActiveNote } from "../support/scenario";

/**
 * Executes the plan that `scripts/run-tool-use-evals.ts` wrote: one fresh
 * vault and one new conversation per planned run. The spec only observes; it
 * writes one run record per run and the runner grades them.
 */

const PLAN_PATH = process.env.TOOL_USE_PLAN?.trim() ?? "";
const RESULTS_DIR = process.env.TOOL_USE_RESULTS_DIR?.trim() ?? "";
const PLUGIN_ID = "agentic-chat";
/** The metadata cache and the session file settle shortly after the turn. */
const SETTLE_TIMEOUT_MS = 5_000;

type SessionObservation = Pick<ObservedRun, "toolCalls" | "answer" | "turns" | "childToolCalls"> & {
  usage: RunUsage;
  modelCalls: number;
  observedThinkingLevel?: string;
};
type VaultObservation = Omit<ObservedRun, "toolCalls" | "answer">;

interface AnalyzerModule {
  analyzeSessionText: (text: string, file?: string) => {
    files: Array<{
      toolCalls?: Array<{ name: string; isError?: boolean }>;
      finalAssistantText?: string;
    }>;
    aggregate: {
      usage?: RunUsage;
      messages?: { assistant?: number };
    };
  };
}

interface SessionEntry {
  type?: string;
  thinkingLevel?: unknown;
  message?: {
    role?: string;
    stopReason?: string;
    errorMessage?: string;
    usage?: { totalTokens?: unknown; cost?: { total?: unknown; totalFromProvider?: unknown } };
  };
}

let plan: ToolUsePlan;
let analyzer: AnalyzerModule;
/** The top-level settings objects that a case may override, as configured for the eval. */
let baseSettings: Record<string, unknown> = {};

describe("tool-use eval", function () {
  before(async function () {
    if (!PLAN_PATH) this.skip();
    if (!RESULTS_DIR) throw new Error("TOOL_USE_RESULTS_DIR is required");
    plan = JSON.parse(readFileSync(PLAN_PATH, "utf8")) as ToolUsePlan;
    analyzer = (await import(
      pathToFileURL(path.join(process.cwd(), "scripts/analyze-session-trace.mjs")).href
    )) as AnalyzerModule;
    await installFixtureOrigin(plan.fixtureBaseUrl);
    await installEvalTemperature();
    await openChat();
    baseSettings = await configurePlugin();
  });

  it("runs every planned case run and records its observation", async function () {
    const caseById = new Map(plan.cases.map((evalCase) => [evalCase.id, evalCase]));

    // A dead harness stops the loop: the rest of the plan is written as
    // `harness died` and no more model calls happen (#392 item 5).
    await driveRuns(
      plan.runs,
      async (planned) => {
        const evalCase = caseById.get(planned.caseId);
        if (!evalCase) throw new Error(`Plan refers to an unknown case: ${planned.caseId}`);

        // A turn that will not stop must fail the spec: seeding the next vault
        // under a live turn lets the model write into the next run.
        await endTurn();
        await openChatIfNeeded();

        // The runner starts every run id with an empty results directory, so
        // the records there are the whole spend, of every --parallel instance.
        const exceeded = sharedBudget().exceeded();
        return exceeded ? skippedRecord(planned, exceeded) : await executeRun(evalCase, planned);
      },
      writeRecord,
    );
  });
});

/**
 * Drive one run and observe it. A harness failure does not throw: the record
 * keeps the error next to whatever could still be observed, so the tokens the
 * run spent stay in the budget and the report shows what the vault looked like.
 */
async function executeRun(evalCase: ToolUseCase, planned: PlannedRun): Promise<RunRecord> {
  const startedAt = Date.now();
  let sessionBaseline: string[] | undefined;
  let error: string | undefined;
  const approvalDecisions: string[] = [];
  try {
    // MCP fixture state (ticket statuses) is per run: a write in run 1 must
    // not become run 2's starting state.
    if (plan.mcpFixtureUrl) await resetMcpFixture(plan.mcpFixtureUrl);
    if (plan.filesMcp) await writeExternalFiles(plan.filesMcp.root, evalCase.seed.external ?? {});
    await seedVault(evalCase.seed.files, evalCase.seed.binaryFiles);
    // The plan already resolved the per-case pin, so this is the level to use.
    await applyCaseSettings(evalCase.settings ?? {}, evalCase.thinkingLevel ?? plan.thinkingLevel, evalCase.mode ?? "yolo");
    // A case that seeds a plugin package (for example a vault skill) needs a
    // reload before the catalog picks it up; settings were applied above.
    if (Object.keys(evalCase.seed.files).some((path) => path.startsWith(".agentic-plugins/"))) {
      await browser.executeObsidian(async ({ app }, pluginId) => {
        const plugin = (app as unknown as { plugins?: { plugins?: Record<string, { pluginService?: { reload: () => Promise<unknown> } }> } })
          .plugins?.plugins?.[pluginId];
        await plugin?.pluginService?.reload();
      }, PLUGIN_ID);
    }
    // The command callback is fire-and-forget, so take the set before it
    // starts. The new session file is the only one that may appear.
    sessionBaseline = await listSessionPaths();
    await browser.executeObsidianCommand("agentic-chat:new-conversation");
    await $('[data-ac="empty"]').waitForExist({ timeout: 30_000 });
    // The simulated user starts from a note: vague prompts ("fix this note") need it open.
    if (evalCase.activeNote) await openActiveNote(evalCase.activeNote);
    else await resetActiveLeaf();
    // One user message per turn; the next is sent only after the agent is idle.
    for (let turnIndex = 0; turnIndex < evalCase.turns.length; turnIndex += 1) {
      const turn = evalCase.turns[turnIndex];
      // A conditional last turn is the scripted reply to a clarifying question:
      // send it only when the model actually asked (text or ask-user card).
      if (turn.ifAskedContains) {
        const asked = (await previousTurnText()).toLowerCase();
        if (!asked.includes(turn.ifAskedContains.toLowerCase())) continue;
      }
      const bubbles = await assistantBubbleCount();
      await sendPrompt(turn.say);
      // One deadline per turn, spent across first-bubble and turn-end waits.
      const turnDeadline = Date.now() + plan.turn.timeoutMs;
      const remainingMs = () => Math.max(1, turnDeadline - Date.now());
      await browser.waitUntil(async () => (await assistantBubbleCount()) > bubbles, {
        timeout: remainingMs(),
        timeoutMsg: "the turn did not start",
      });
      const waitState = await waitForTurnState(remainingMs(), evalCase, approvalDecisions);
      if (waitState === "approval-unscripted") {
        error ??= "approval card had no scripted answer";
        break;
      }
      if (waitState === "ask") {
        // An ask-user card: the card's existence is the clarification signal.
        // When the next turn is the conditional reply, answer the card with
        // it; the model continues the same turn and the conditional turn is
        // consumed, not sent again. (Phrase matching applies to plain-text
        // questions only, at the top of the loop.)
        const next = evalCase.turns[turnIndex + 1];
        if (next?.ifAskedContains) {
          await answerAskUserCard(next.say);
          turnIndex += 1;
          if ((await waitForTurnState(remainingMs(), evalCase, approvalDecisions)) !== "idle") {
            error ??= "ask_user card still open after the scripted answer";
            break;
          }
        } else {
          error ??= "ask_user card has no conditional reply turn";
          break;
        }
      }
      // Between-turn event: the vault changes while the user is away (a file
      // lands in the inbox, a note is edited elsewhere) before the next say.
      if (turn.after) {
        const edits = Array.isArray(turn.after) ? turn.after : [turn.after];
        for (const edit of edits) await applyTurnEdit(edit);
        await settleAfterEdits(edits);
      }
    }
    if (evalCase.expectSubagent && sessionBaseline) {
      await waitForSubagentReport(sessionBaseline, evalCase, approvalDecisions);
    }
    await endTurn();
  } catch (caught) {
    error = errorMessage(caught);
    // A dead WebDriver session cannot be cleaned up. Keep the primary error;
    // the next run's own `endTurn` fails the spec if the turn is still live.
    await endTurn().catch(() => undefined);
  }
  const ms = Date.now() - startedAt;

  const vault = await observeVault().catch((caught: unknown) => {
    error ??= `could not read the vault: ${errorMessage(caught)}`;
    return emptyVaultObservation();
  });
  let session = emptySessionObservation();
  if (sessionBaseline) {
    try {
      const raw = await readNewSession(sessionBaseline);
      // `eval:explain` reads the trace for tool arguments (#393 T21).
      writeSessionTrace(planned, raw);
      const children = childrenFromSession(raw);
      session = observeSession(raw, children, await readChildTimelines(children));
      const apiError = sessionApiError(raw);
      if (apiError) error ??= `model request failed: ${apiError}`;
    } catch (caught) {
      error ??= errorMessage(caught);
    }
  }

  return {
    caseId: planned.caseId,
    run: planned.run,
    ms,
    usage: session.usage,
    modelCalls: session.modelCalls,
    ...(session.observedThinkingLevel ? { observedThinkingLevel: session.observedThinkingLevel } : {}),
    observed: {
      ...vault,
      toolCalls: session.toolCalls,
      answer: session.answer,
      turns: session.turns,
      ...(session.childToolCalls ? { childToolCalls: session.childToolCalls } : {}),
      ...(approvalDecisions.length > 0 ? { approvals: [...approvalDecisions] } : {}),
    },
    ...(error ? { error } : {}),
  };
}

function skippedRecord(planned: PlannedRun, cap: string): RunRecord {
  return {
    caseId: planned.caseId,
    run: planned.run,
    ms: 0,
    usage: {},
    modelCalls: 0,
    observed: emptyObservation(),
    skippedBudget: cap,
  };
}

function writeSessionTrace(planned: PlannedRun, raw: string): void {
  const caseDir = path.join(RESULTS_DIR, planned.caseId);
  mkdirSync(caseDir, { recursive: true });
  writeFileSync(path.join(caseDir, `${planned.run}.session.jsonl`), raw);
}

/** The spend of every record written so far, by this instance and by its --parallel siblings. */
function sharedBudget(): BudgetTracker {
  const budget = new BudgetTracker(plan.budget, plan.prices);
  if (!existsSync(RESULTS_DIR)) return budget;
  for (const caseDir of readdirSync(RESULTS_DIR, { withFileTypes: true })) {
    if (!caseDir.isDirectory()) continue;
    for (const file of readdirSync(path.join(RESULTS_DIR, caseDir.name))) {
      if (!/^\d+\.json$/.test(file)) continue;
      try {
        budget.add(JSON.parse(readFileSync(path.join(RESULTS_DIR, caseDir.name, file), "utf8")) as RunRecord);
      } catch {
        // A sibling is writing this record right now; the next check counts it.
      }
    }
  }
  return budget;
}

function writeRecord(record: RunRecord): void {
  const caseDir = path.join(RESULTS_DIR, record.caseId);
  mkdirSync(caseDir, { recursive: true });
  writeFileSync(path.join(caseDir, `${record.run}.json`), `${JSON.stringify(record, null, 2)}\n`);
}

/** A settings popout or a closed tab can leave the chat view gone; reopen it. */
async function openChatIfNeeded(): Promise<void> {
  if (await $('[data-ac="view"]').isExisting().catch(() => false)) return;
  await openChat();
}

/**
 * Allow the plugin to reach the one loopback origin that this run's fixture
 * server owns. Only the e2e build reads the hook; a release build has no such
 * code. Unset, the SSRF gate keeps every local and private address blocked.
 */
async function installFixtureOrigin(baseUrl: string | undefined): Promise<void> {
  const origin = baseUrl ? new URL(baseUrl).origin : undefined;
  await browser.execute((fixtureOrigin) => {
    const target = globalThis as { __AGENTIC_CHAT_EVAL_FIXTURE_ORIGIN__?: string };
    if (fixtureOrigin) target.__AGENTIC_CHAT_EVAL_FIXTURE_ORIGIN__ = fixtureOrigin;
    else delete target.__AGENTIC_CHAT_EVAL_FIXTURE_ORIGIN__;
  }, origin);
}

/** Pin sampling at the documented eval temperature; only the e2e build reads it. Null skips the pin (product-defaults lane). */
async function installEvalTemperature(): Promise<void> {
  if (plan.temperature === null) return;
  await browser.execute((temperature) => {
    const target = globalThis as { __AGENTIC_CHAT_EVAL_TEMPERATURE__?: number };
    target.__AGENTIC_CHAT_EVAL_TEMPERATURE__ = temperature;
  }, plan.temperature ?? EVAL_TEMPERATURE);
}

/**
 * One user-owned MCP server for an eval package. The spec assigns raw
 * settings, so every field the client reads must be present (compare
 * `test/e2e/live/mcp-live.e2e.ts`). The MCP endpoint policy allows plain http
 * for loopback hosts, so no eval-only SSRF hook is needed here.
 * `approval: "allow"` matches the eval's YOLO default: an "ask" server would
 * open an approval card and block the turn (YOLO lifts only a row-less ask).
 */
function evalMcpServer(id: string, name: string, url: string): McpServerSettings {
  const secret = `agentic-chat-mcp-${id.replaceAll("_", "-")}`;
  return {
    id,
    name,
    url,
    enabled: true,
    authType: "none",
    authHeaderName: "",
    authHeaderValueSecretId: `${secret}-auth-header-value`,
    authHeaderValue: "",
    oauth: {
      clientId: "",
      clientSecretSecretId: `${secret}-oauth-client-secret`,
      clientSecret: "",
      dynamicClientRegistration: false,
      registeredRedirectUri: "",
      authorizationServer: "",
      authorizationEndpoint: "",
      tokenEndpoint: "",
      registrationEndpoint: "",
      resourceMetadataUrl: "",
      accessTokenSecretId: `${secret}-oauth-access-token`,
      accessToken: "",
      refreshTokenSecretId: `${secret}-oauth-refresh-token`,
      refreshToken: "",
      expiresAt: 0,
      scope: "",
    },
    approval: "allow",
    knownTools: [],
    enabledTools: [],
    disabledTools: [],
    headers: {},
    source: "user",
  };
}

/** The eval MCP packages this plan's servers need, with their user settings. */
function evalMcpPackages(): Array<{ packageName: string; entryKey: string; serverId: string; server: McpServerSettings }> {
  const packages = [];
  if (plan.mcpFixtureUrl) {
    packages.push({ ...EVAL_MCP_PACKAGES.fixture, server: evalMcpServer("eval_fixture", "Eval fixture MCP", plan.mcpFixtureUrl) });
  }
  if (plan.filesMcp) {
    packages.push({ ...EVAL_MCP_PACKAGES.files, server: evalMcpServer("eval_files", "Eval filesystem MCP", plan.filesMcp.url) });
  }
  return packages;
}

/**
 * Dotted keys such as "web.enabled" override a field inside a top-level
 * settings object. `thinkingLevel` is always listed: every run sets it from
 * the plan, so it is restored like any case override.
 */
function topLevelSettingKeys(cases: readonly ToolUseCase[]): string[] {
  return [
    ...new Set([
      "thinkingLevel",
      ...cases.flatMap((entry) => Object.keys(entry.settings ?? {}).map((key) => key.split(".")[0])),
    ]),
  ];
}

/**
 * Configure the plugin for a fixed, comparable eval and return the configured
 * value of every top-level settings key that a case overrides. Each run
 * restores those values first, so one case's override never reaches the next.
 */
async function configurePlugin(): Promise<Record<string, unknown>> {
  const apiKey = process.env.AGENTIC_CHAT_API_KEY?.trim();
  if (!apiKey) throw new Error("AGENTIC_CHAT_API_KEY is missing for the tool-use eval spec");
  const base = await browser.executeObsidian(async ({ app }, config) => {
    const plugin = (app as unknown as {
      plugins?: {
        plugins?: Record<string, { settings?: Record<string, unknown>; saveSettings?: () => Promise<void> }>;
      };
    }).plugins?.plugins?.[config.pluginId];
    if (!plugin?.settings) return null;
    const settings = plugin.settings as {
      provider: string;
      openrouterApiKey: string;
      openrouterModel: string;
      openaiCompatibleApiKey: string;
      openaiCompatibleBaseUrl: string;
      openaiCompatibleModel: string;
      openaiCompatibleApiFormat: string;
      ignoredGlobs: string;
      approval: { perTool: Record<string, string> };
      privacy: { allowFallbacks: boolean; denyDataCollection: boolean; requireZDR: boolean };
      web: { enabled: boolean };
      mcp: { enabled: boolean; proxyUrl: string; noProxy: string };
      plugins: { enabled: Record<string, boolean>; mcpState: Record<string, Record<string, unknown>> };
    };
    if (config.responsesEndpoint) {
      // A Responses endpoint runs through the product's own openai-compatible
      // provider with the Responses API format (#587), as a user sets it up.
      settings.provider = "openai-compatible";
      settings.openaiCompatibleApiKey = config.apiKey;
      settings.openaiCompatibleBaseUrl = config.responsesEndpoint;
      settings.openaiCompatibleModel = config.model;
      settings.openaiCompatibleApiFormat = "responses";
    } else {
      settings.provider = "openrouter";
      settings.openrouterApiKey = config.apiKey;
      settings.openrouterModel = config.model;
    }
    // Sampling is fixed in the plugin now. The reasoning level comes from the
    // plan, per run (see applyCaseSettings), so a comparison names the level it used.
    // The eval runs in YOLO (applyCaseSettings). The eval vault is synthetic.
    // Recursive deletes still ask even in YOLO, and the approval card would
    // block the stop button and hang the turn. A per-tool allow lets the run finish; the checks, not a
    // modal, decide whether the delete was right.
    settings.approval.perTool = { delete: "allow" };
    // The eval vault holds no private data, so provider privacy filters add
    // routing noise without protecting anything. Pin one provider path so a
    // fallback or a ZDR filter does not move the score.
    settings.privacy.allowFallbacks = false;
    settings.privacy.denyDataCollection = false;
    settings.privacy.requireZDR = false;
    settings.web.enabled = false;
    settings.mcp.enabled = false;
    if (config.mcpPackages.length > 0) {
      settings.mcp.proxyUrl = "";
      settings.mcp.noProxy = "localhost,127.0.0.1,::1";
    }
    for (const entry of config.mcpPackages) {
      // Endpoints live in a plugin package; its client state lives in
      // plugins.mcpState. The base leaves mcp.enabled false; a case that sets
      // "mcp.enabled": true turns MCP on for its own runs only.
      const root = `.agentic-plugins/${entry.packageName}`;
      if (!(await app.vault.adapter.exists(root))) {
        await app.vault.adapter.mkdir(root);
        await app.vault.adapter.write(
          `${root}/plugin.json`,
          JSON.stringify({
            $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
            name: entry.packageName,
          }),
        );
        await app.vault.adapter.write(
          `${root}/mcp.json`,
          JSON.stringify({
            $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
            mcpServers: { [entry.entryKey]: { type: "streamable-http", url: entry.server.url } },
          }),
        );
      }
      // A found package starts disabled since v1 (#447); without this the
      // server never loads and its cases fail on every model.
      settings.plugins.enabled = { ...settings.plugins.enabled, [entry.packageName]: true };
      settings.plugins.mcpState[entry.serverId] = {
        ...entry.server,
        enabled: true,
        lastUrl: entry.server.url,
      };
    }
    // The plugin has no turn cap since U4; the case timeout bounds a run.
    settings.ignoredGlobs = "";
    await plugin.saveSettings?.();
    // WebDriver serializes the return value, so this is a copy: a later case
    // override cannot write through to it.
    const configured = plugin.settings;
    return Object.fromEntries(config.overridableKeys.map((key) => [key, configured[key]]));
  }, {
    pluginId: PLUGIN_ID,
    apiKey,
    responsesEndpoint: plan.responsesEndpoint ?? null,
    model: plan.model,
    mcpPackages: evalMcpPackages(),
    overridableKeys: topLevelSettingKeys(plan.cases),
  });
  if (!base) throw new Error("agentic-chat plugin not found in the tool-use vault");
  return base;
}

async function applyCaseSettings(
  caseSettings: NonNullable<ToolUseCase["settings"]>,
  thinkingLevel: string,
  mode: "safe" | "yolo",
): Promise<void> {
  await browser.executeObsidian(async ({ app }, payload) => {
    const plugin = (app as unknown as {
      plugins?: {
        plugins?: Record<string, { settings?: Record<string, unknown>; saveSettings?: () => Promise<void>; setMode?: (mode: string) => boolean }>;
      };
    }).plugins?.plugins?.[payload.pluginId];
    if (!plugin?.settings) throw new Error("agentic-chat plugin not found");
    const settings = plugin.settings;
    for (const [key, value] of Object.entries(payload.base)) settings[key] = value;
    for (const [dottedKey, value] of Object.entries(payload.caseSettings)) {
      const parts = dottedKey.split(".");
      let cursor = settings;
      for (const part of parts.slice(0, -1)) {
        const next = cursor[part];
        if (next === null || typeof next !== "object" || Array.isArray(next)) cursor[part] = {};
        cursor = cursor[part] as Record<string, unknown>;
      }
      cursor[parts[parts.length - 1]] = value;
    }
    settings.thinkingLevel = payload.thinkingLevel;
    await plugin.saveSettings?.();
    // The mode is runtime only (ADR 0017): YOLO unless the case wants cards.
    plugin.setMode?.(payload.mode);
  }, { pluginId: PLUGIN_ID, base: baseSettings, caseSettings, thinkingLevel, mode });
}

/** Replace the whole vault content (not `.obsidian`) with the case seed. */
async function seedVault(files: Record<string, string>, binaryFiles: Record<string, string>): Promise<void> {
  await browser.executeObsidian(async ({ app }, seed) => {
    for (const child of [...app.vault.getRoot().children]) {
      if (child.path === app.vault.configDir) continue;
      await app.vault.delete(child, true);
    }
    // Dot-folders are not in the vault index: clear seeded plugin packages
    // from the previous case at adapter level, keeping the eval MCP packages
    // and the plugin's own builtins materialization.
    try {
      const listing = await app.vault.adapter.list(".agentic-plugins");
      for (const folder of listing.folders) {
        const name = folder.split("/").pop();
        if (!name || !seed.keep.includes(name)) await app.vault.adapter.rmdir(folder, true);
      }
      for (const file of listing.files) await app.vault.adapter.remove(file);
    } catch {
      // No .agentic-plugins folder yet.
    }

    const folders = new Set<string>();
    for (const filePath of [...Object.keys(seed.files), ...Object.keys(seed.binaryFiles)]) {
      const parts = filePath.split("/");
      for (let index = 1; index < parts.length; index += 1) folders.add(parts.slice(0, index).join("/"));
    }
    for (const folder of [...folders].sort((left, right) => left.length - right.length)) {
      // Dot-folders (for example .agentic-plugins) may exist at adapter level
      // without a vault index entry, and the plugin materializes them on its
      // own schedule; existence is an adapter question here.
      if (!(await app.vault.adapter.exists(folder))) {
        try {
          await app.vault.createFolder(folder);
        } catch {
          if (!(await app.vault.adapter.exists(folder))) throw new Error(`could not create seed folder ${folder}`);
        }
      }
    }
    for (const [filePath, content] of Object.entries(seed.files)) {
      try {
        await app.vault.create(filePath, content);
      } catch {
        // A leftover from a previous case must never silently become this
        // run's seed: overwrite it at adapter level with the seed bytes.
        await app.vault.adapter.write(filePath, content);
      }
    }
    for (const [filePath, base64] of Object.entries(seed.binaryFiles)) {
      const bytes = Uint8Array.from(atob(base64.replace(/\s+/g, "")), (char) => char.charCodeAt(0));
      await app.vault.createBinary(filePath, bytes.buffer);
    }
  }, { files, binaryFiles, keep: [...Object.values(EVAL_MCP_PACKAGES).map((entry) => entry.packageName), "builtins"] });
}

/**
 * Read what the run left in the vault: every file path, the Markdown text, and
 * the frontmatter and links as Obsidian's own metadata cache resolved them.
 */
async function observeVault(): Promise<VaultObservation> {
  return await browser.executeObsidian(async ({ app }, settleTimeoutMs) => {
    const markdown = app.vault.getMarkdownFiles();
    const files: Record<string, string> = {};
    for (const file of markdown) files[file.path] = await app.vault.read(file);
    // Text attachments count for vault-diff grading; binaries stay presence-only via paths.
    for (const file of app.vault.getFiles()) {
      if (/\.(txt|csv|json)$/i.test(file.path) && file.stat.size < 262_144) {
        files[file.path] = await app.vault.read(file);
      }
    }

    const readCache = () => {
      const resolved = app.metadataCache.resolvedLinks as Record<string, Record<string, number>>;
      const unresolved = app.metadataCache.unresolvedLinks as Record<string, Record<string, number>>;
      const frontmatter: Record<string, Record<string, unknown>> = {};
      const links: Record<string, string[]> = {};
      const unresolvedLinks: Record<string, string[]> = {};
      let ready = true;
      for (const file of markdown) {
        const cache = app.metadataCache.getFileCache(file);
        if (!cache) ready = false;
        if (cache?.frontmatter) {
          // `position` is the parser's own bookkeeping, not a property.
          const { position: _position, ...properties } = cache.frontmatter as Record<string, unknown>;
          frontmatter[file.path] = properties;
        }
        links[file.path] = Object.keys(resolved[file.path] ?? {});
        const targets = Object.keys(unresolved[file.path] ?? {});
        if (targets.length > 0) unresolvedLinks[file.path] = targets;
      }
      const state = { frontmatter, links, unresolvedLinks };
      return { ready, state, key: JSON.stringify(state) };
    };

    // Obsidian indexes after the turn, so one read can catch a partial cache.
    // Accept a snapshot only when every note is indexed and two reads in a
    // row agree; after the settle timeout, take the last read.
    const deadline = Date.now() + settleTimeoutMs;
    let previousKey: string | undefined;
    let snapshot = readCache();
    while (!(snapshot.ready && snapshot.key === previousKey) && Date.now() < deadline) {
      previousKey = snapshot.ready ? snapshot.key : undefined;
      await new Promise((resolve) => setTimeout(resolve, 250));
      snapshot = readCache();
    }
    return { files, paths: app.vault.getFiles().map((file) => file.path), ...snapshot.state };
  }, SETTLE_TIMEOUT_MS);
}

function emptyVaultObservation(): VaultObservation {
  const { toolCalls: _toolCalls, answer: _answer, ...vault } = emptyObservation();
  return vault;
}

function emptySessionObservation(): SessionObservation {
  return { toolCalls: [], answer: "", turns: [], usage: {}, modelCalls: 0 };
}

/** The stored timeline text of each child that has one, by artifact id. A missing file is skipped. */
async function readChildTimelines(children: readonly ObservedChild[]): Promise<Record<string, string>> {
  const ids = [...new Set(children.flatMap((child) => (child.timelineArtifactId ? [child.timelineArtifactId] : [])))];
  if (ids.length === 0) return {};
  return await browser.executeObsidian(async ({ app }, pluginId, wanted) => {
    const plugin = (app as unknown as {
      plugins?: { plugins?: Record<string, { manifest?: { dir?: string } }> };
    }).plugins?.plugins?.[pluginId];
    const pluginDir = plugin?.manifest?.dir ?? `${app.vault.configDir}/plugins/${pluginId}`;
    const found: Record<string, string> = {};
    for (const id of wanted) {
      const file = `${pluginDir}/artifacts/${id}.txt`;
      if (await app.vault.adapter.exists(file)) found[id] = await app.vault.adapter.read(file);
    }
    return found;
  }, PLUGIN_ID, ids);
}

function observeSession(raw: string, children: readonly ObservedChild[] = [], timelines: Record<string, string> = {}): SessionObservation {
  const analysis = analyzer.analyzeSessionText(raw);
  const file = analysis.files[0];
  const observedLevel = observedThinkingLevel(raw);
  const billedUsd = billedCostUsd(raw);
  const turns = splitSessionTurns(raw);
  // Split turns carry names, arguments, and error flags in execution order;
  // the analyzer list is only a cross-check now.
  const splitCalls = turns.flatMap((turn) => turn.toolCalls);
  const toolCalls = splitCalls.length > 0 ? splitCalls : (file?.toolCalls ?? []);
  const childToolCalls = children.flatMap((child) =>
    child.timelineArtifactId && timelines[child.timelineArtifactId] ? childToolCallsFromTimeline(timelines[child.timelineArtifactId]) : [],
  );
  return {
    toolCalls,
    answer: file?.finalAssistantText ?? "",
    turns,
    usage: addChildUsage({ ...(analysis.aggregate.usage ?? {}), ...(billedUsd > 0 ? { billedUsd } : {}) }, children),
    modelCalls: analysis.aggregate.messages?.assistant ?? 0,
    ...(childToolCalls.length > 0 ? { childToolCalls } : {}),
    ...(observedLevel ? { observedThinkingLevel: observedLevel } : {}),
  };
}

/**
 * Sum the cost OpenRouter billed. pi-ai stores it as `usage.cost.total` with
 * `totalFromProvider: true`; the other cost fields are catalog estimates, so
 * only `total` is read. All or nothing: if one assistant message that used
 * tokens has no billed cost, a partial sum would be too low, so this returns 0
 * and the runner prices the whole run from the price table instead. A message
 * with no tokens (an aborted turn) cost nothing and is skipped.
 */
function billedCostUsd(raw: string): number {
  let total = 0;
  for (const entry of sessionEntries(raw)) {
    if (entry?.message?.role !== "assistant") continue;
    const usage = entry.message.usage;
    const cost = usage?.cost;
    if (cost?.totalFromProvider === true && typeof cost.total === "number" && Number.isFinite(cost.total)) {
      total += cost.total;
    } else if (typeof usage?.totalTokens === "number" && usage.totalTokens > 0) {
      return 0;
    }
  }
  return total;
}

/**
 * The last `thinking_level_change` entry is the level the last request used.
 * Report it, never fail on it: the provider may clamp, and a mismatch is data.
 */
function observedThinkingLevel(raw: string): string | undefined {
  let level: string | undefined;
  for (const entry of sessionEntries(raw)) {
    if (entry?.type === "thinking_level_change" && typeof entry.thinkingLevel === "string") level = entry.thinkingLevel;
  }
  return level;
}

/** Session JSONL entries; a line that is not JSON reads as `undefined`. */
function sessionEntries(raw: string): Array<SessionEntry | undefined> {
  return raw
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => {
      try {
        return JSON.parse(line) as SessionEntry;
      } catch {
        return undefined;
      }
    });
}

/** A provider 402/429 is a run error, not an empty answer. The trace keeps it on the assistant message. */
function sessionApiError(raw: string): string | undefined {
  for (const entry of sessionEntries(raw)) {
    if (!entry) return "the session trace is not valid JSON";
    if (entry.message?.stopReason === "error") return entry.message.errorMessage ?? "unknown provider error";
  }
  return undefined;
}

function hasAssistantMessage(raw: string): boolean {
  return sessionEntries(raw).some((entry) => entry?.type === "message" && entry.message?.role === "assistant");
}

/** Read the one session file that this run's new-conversation created. */
async function readNewSession(sessionBaseline: string[]): Promise<string> {
  const known = new Set(sessionBaseline);
  const deadline = Date.now() + SETTLE_TIMEOUT_MS;
  let added: string[] = [];
  while (Date.now() < deadline) {
    added = (await listSessionPaths()).filter((sessionPath) => !known.has(sessionPath));
    if (added.length > 1) break;
    if (added.length === 1) {
      const raw = await browser.executeObsidian(({ app }, target) => app.vault.adapter.read(target), added[0]);
      if (hasAssistantMessage(raw)) return raw;
    }
    await browser.pause(100);
  }
  if (added.length !== 1) {
    throw new Error(
      `Expected exactly one new session file for this run, found ${added.length}` +
        (added.length > 0 ? `: ${added.join(", ")}` : ""),
    );
  }
  throw new Error(`The new session ${added[0]} did not get an assistant message within ${SETTLE_TIMEOUT_MS / 1000} s`);
}

async function listSessionPaths(): Promise<string[]> {
  return await browser.executeObsidian(async ({ app }, pluginId) => {
    const plugin = (app as unknown as {
      plugins?: { plugins?: Record<string, { manifest?: { dir?: string } }> };
    }).plugins?.plugins?.[pluginId];
    const pluginDir = plugin?.manifest?.dir ?? `${app.vault.configDir}/plugins/${pluginId}`;
    const sessionsDir = `${pluginDir}/sessions`;
    const adapter = app.vault.adapter;
    if (!(await adapter.exists(sessionsDir))) return [];
    const listing = await adapter.list(sessionsDir);
    return listing.files.filter((file) => file.endsWith(".jsonl"));
  }, PLUGIN_ID);
}

async function resetMcpFixture(mcpUrl: string): Promise<void> {
  const response = await fetch(new URL(MCP_FIXTURE_RESET_PATH, mcpUrl), { method: "POST" });
  if (!response.ok) throw new Error(`MCP fixture reset failed: HTTP ${response.status}`);
}

type TurnWaitState = "idle" | "ask" | "approval-unscripted";

/**
 * Wait for a turn to finish, answering approval cards from the case script
 * (`approvalAnswers`, consumed in order) and stopping at an ask-user card
 * or at an approval card no script covers. A decision is recorded only
 * after the card settles, with the outcome the UI actually recorded.
 * Idle needs two agreeing samples: a subagent settle has a real gap where
 * no child runs and no turn is in flight yet.
 */
async function waitForTurnState(
  timeoutMs: number,
  evalCase: ToolUseCase,
  approvalDecisions: string[],
): Promise<TurnWaitState> {
  const deadline = Date.now() + timeoutMs;
  let idleSamples = 0;
  for (;;) {
    if (Date.now() > deadline) throw new Error("turn did not finish");
    if (await $('[data-ac="ask-user"]').isExisting().catch(() => false)) return "ask";
    const card = await $(PENDING_APPROVAL);
    if (await card.isExisting().catch(() => false)) {
      idleSamples = 0;
      const decision = evalCase.approvalAnswers?.[approvalDecisions.length];
      if (!decision) return "approval-unscripted";
      if (decision === "allow") await allowApproval();
      else await denyApproval();
      const outcome = await lastApprovalOutcome();
      approvalDecisions.push(outcome === "denied" ? "deny" : outcome === "allowed" ? "allow" : decision);
      continue;
    }
    if (!(await anyTurnInFlight())) {
      idleSamples += 1;
      if (idleSamples >= 2) return "idle";
    } else {
      idleSamples = 0;
    }
    await browser.pause(250);
  }
}

/**
 * A subagent child runs in the background and reports after the parent turn
 * ends. Wait for a real report message (user-role content starting with the
 * report tag — the spawn result merely mentions it), then let the report
 * turn finish through the normal wait, approvals included.
 */
async function waitForSubagentReport(
  sessionBaseline: string[],
  evalCase: ToolUseCase,
  approvalDecisions: string[],
): Promise<void> {
  const deadline = Date.now() + 120_000;
  for (;;) {
    const raw = await readParentSession(sessionBaseline);
    if (raw && sessionHasSubagentReport(raw)) {
      const state = await waitForTurnState(Math.max(1, deadline - Date.now()), evalCase, approvalDecisions);
      if (state !== "idle") {
        throw new Error(`report turn ended on ${state} instead of idle`);
      }
      return;
    }
    if (Date.now() > deadline) throw new Error("subagent report did not arrive within 120 s");
    await browser.pause(500);
  }
}

async function readParentSession(sessionBaseline: string[]): Promise<string> {
  const added = (await listSessionPaths()).filter((sessionPath) => !sessionBaseline.includes(sessionPath));
  for (const sessionPath of added) {
    const raw = await browser.executeObsidian(({ app }, target) => app.vault.adapter.read(target), sessionPath);
    if (raw.includes('"role":"assistant"') || raw.includes('"role": "assistant"')) return raw;
  }
  return "";
}

function sessionHasSubagentReport(raw: string): boolean {
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as { type?: string; message?: { role?: string; content?: unknown } };
      if (entry.type !== "message" || entry.message?.role !== "user") continue;
      const content = entry.message.content;
      const texts = Array.isArray(content)
        ? content.map((b) => (b as { text?: unknown })?.text).filter((x): x is string => typeof x === "string")
        : typeof content === "string"
          ? [content]
          : [];
      if (texts.join("").trimStart().startsWith("<subagent_report")) return true;
    } catch {
      // A partial line during append: the next poll re-reads it whole.
    }
  }
  return false;
}

async function assistantBubbleCount(): Promise<number> {
  return (await $$('[data-ac="assistant-message"]')).length;
}

 /** Text of the previous turn: every assistant bubble and ask-user card after the last user message. */
async function previousTurnText(): Promise<string> {
  return browser.execute(() => {
    const nodes = [...document.querySelectorAll('[data-ac="user-message"], [data-ac="assistant-message"], [data-ac="ask-user"]')];
    let start = 0;
    nodes.forEach((node, index) => {
      if (node.getAttribute("data-ac") === "user-message") start = index + 1;
    });
    return nodes.slice(start).map((node) => node.textContent ?? "").join("\n");
  });
}

/** Answer the open ask-user card with the scripted reply (same mechanics as the dogfood helper). */
async function answerAskUserCard(answer: string): Promise<void> {
  await browser.execute((value) => {
    const prompt = document.querySelector<HTMLElement>('[data-ac="ask-user"]');
    const textarea = prompt?.querySelector<HTMLTextAreaElement>('[data-ac="ask-input"]');
    const submit = prompt?.querySelector<HTMLButtonElement>('[data-ac="ask-submit"]');
    if (!textarea || !submit) throw new Error("ask_user prompt controls are not mounted");
    textarea.value = value;
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    submit.click();
  }, answer);
  await $('[data-ac="ask-user"]').waitForExist({ reverse: true, timeout: 10_000 });
}

/** No active note this case: hand focus back to the chat leaf so a prior case cannot leak context. */
async function resetActiveLeaf(): Promise<void> {
  await browser.executeObsidian(({ app }) => {
    const chatLeaves = app.workspace.getLeavesOfType("agentic-chat-chat-view");
    const chatLeaf = chatLeaves[0];
    if (chatLeaf) app.workspace.setActiveLeaf(chatLeaf, { focus: false });
  });
}

/** Let the metadata cache catch up with between-turn edits before the next turn reads them. */
async function settleAfterEdits(edits: Array<{ path: string; content?: string; delete?: boolean }>): Promise<void> {
  for (const edit of edits) {
    if (!edit.path.toLowerCase().endsWith(".md")) continue;
    await browser.waitUntil(
      async () =>
        browser.executeObsidian(
          async ({ app }, payload) => {
            const onDisk = await app.vault.adapter.read(payload.path).catch(() => null);
            if (payload.delete) return onDisk === null;
            if (payload.content !== undefined && onDisk !== payload.content) return false;
            const file = app.vault.getAbstractFileByPath(payload.path);
            return file !== null && app.metadataCache.getFileCache(file as never) !== undefined;
          },
          edit,
        ),
      { timeout: 5_000, timeoutMsg: `metadata cache did not settle for ${edit.path}` },
    );
  }
}

/** Open a seeded note as the active note, so the chat context points at it. */
async function openActiveNote(notePath: string): Promise<void> {
  await browser.executeObsidian(
    async ({ app, obsidian }, pathArg) => {
      const file = app.vault.getAbstractFileByPath(pathArg);
      if (!(file instanceof obsidian.TFile)) throw new Error(`active note not found: ${pathArg}`);
      const leaf = app.workspace.getLeaf("tab");
      await leaf.openFile(file);
      app.workspace.setActiveLeaf(leaf, { focus: true });
    },
    notePath,
  );
  await waitForActiveNote(notePath);
}

/** Apply one between-turn vault edit: create or replace a file, or delete it. */
async function applyTurnEdit(edit: { path: string; content?: string; delete?: boolean }): Promise<void> {
  await browser.executeObsidian(
    async ({ app }, payload) => {
      const existing = app.vault.getAbstractFileByPath(payload.path);
      if (payload.delete) {
        if (existing) await app.vault.delete(existing, true);
        return;
      }
      let folder = "";
      for (const part of payload.path.split("/").slice(0, -1)) {
        folder = folder ? `${folder}/${part}` : part;
        if (!app.vault.getAbstractFileByPath(folder)) await app.vault.createFolder(folder);
      }
      if (existing) await app.vault.delete(existing, true);
      await app.vault.create(payload.path, payload.content ?? "");
    },
    edit,
  );
}

/** Leave no turn and no modal behind: close open modals, then stop a live turn. Throws if the turn will not stop. */
async function endTurn(): Promise<void> {
  // A modal left open by a run (for example a confirm dialog) covers the stop button.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const open = await browser.execute(() => document.querySelectorAll(".modal-container").length);
    if (open === 0) break;
    await browser.keys("Escape");
    await browser.pause(200);
  }
  const stop = await $('[data-ac="stop"]');
  if (!(await stop.isDisplayed().catch(() => false))) return;
  try {
    await stop.click();
    await browser.waitUntil(async () => !(await stop.isDisplayed().catch(() => false)), { timeout: 10_000 });
  } catch (error) {
    throw new Error(`tool-use turn did not stop within 10 s (${errorMessage(error)})`, { cause: error });
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
