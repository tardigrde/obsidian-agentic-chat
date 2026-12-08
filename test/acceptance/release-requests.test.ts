import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as obsidianMock from "obsidian";
import { AgentStreamRuntime } from "../../src/agent/stream-runtime";
import { DEPRECATIONS } from "../../src/deprecations";
import { agentThinkingLevel, resolveTurnModel, type ModelConfig } from "../../src/llm/models";
import { DEFAULT_SETTINGS, mergeSettings } from "../../src/settings-schema";
import { REQUEST_CASES, runRequestCase, stubFetch, stubRequestUrl, type RecordedRequest } from "../../scripts/release-fixtures/requests-core";
import { type AllowedDifference, caseMatches, diffRequests, isAllowed } from "../support/request-diff";

/**
 * Differential N-1 (test plan B4). Every captured release has a
 * `requests.json`: what its own code sent for a fixed table of cases. HEAD runs
 * the same table and the two are compared. A removed field, a changed value, or
 * an added field fails unless the allowlist says why and names where it was
 * decided; an allowlist row that no longer matches a difference fails too.
 * Capture: `npm run capture:release-fixtures -- <tag> --requests`.
 */

const RELEASES = path.join(process.cwd(), "test", "fixtures", "releases");
const ALLOWLIST = JSON.parse(readFileSync(path.join(process.cwd(), "test", "fixtures", "request-diff-allowlist.json"), "utf8")) as AllowedDifference[];
const TAGS = readdirSync(RELEASES, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && existsSync(path.join(RELEASES, entry.name, "requests.json")))
  .map((entry) => entry.name);

const requests: RecordedRequest[] = [];
const headRequests: Record<string, RecordedRequest[]> = {};

describe("requests: HEAD against the captured releases", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", stubFetch(requests));
    (obsidianMock as unknown as { setRequestUrlHandler: (handler: unknown) => void }).setRequestUrlHandler(stubRequestUrl(requests));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    (obsidianMock as unknown as { setRequestUrlHandler: (handler: unknown) => void }).setRequestUrlHandler(undefined);
  });

  it("has at least one captured release", () => {
    expect(TAGS.length, "no test/fixtures/releases/<tag>/requests.json: capture one").toBeGreaterThan(0);
  });

  it("sends the same requests as every captured release, or says why not", async () => {
    for (const testCase of REQUEST_CASES) {
      headRequests[testCase.id] = structuredClone(
        await runRequestCase(testCase, {
          // As the plugin does it: load the stored value (the 1.2 migration runs), clamp it to what the model offers.
          prepare: (config, stored) => {
            const loaded = mergeSettings({ provider: config.provider, thinkingLevel: stored } as never);
            const turn = resolveTurnModel(config as unknown as ModelConfig, loaded.thinkingLevel);
            return { model: turn.model as unknown as Record<string, unknown>, level: agentThinkingLevel(turn.choice) };
          },
          AgentStreamRuntime: AgentStreamRuntime as never,
          defaultSettings: DEFAULT_SETTINGS,
          requests,
        }),
      );
    }
    const unexplained: string[] = [];
    const used = new Set<AllowedDifference>();
    for (const tag of TAGS) {
      const captured = JSON.parse(readFileSync(path.join(RELEASES, tag, "requests.json"), "utf8")) as Record<string, RecordedRequest[]>;
      expect(Object.keys(captured).sort(), `${tag}: the case table changed; recapture`).toEqual(REQUEST_CASES.map((c) => c.id).sort());
      for (const testCase of REQUEST_CASES) {
        for (const difference of diffRequests(captured[testCase.id], headRequests[testCase.id])) {
          const allowed = isAllowed(ALLOWLIST, tag, testCase.id, difference);
          if (allowed) used.add(allowed);
          else unexplained.push(`${tag} ${testCase.id} ${difference.kind} ${difference.path}: ${JSON.stringify(difference.old)} -> ${JSON.stringify(difference.new)}`);
        }
      }
    }
    expect(unexplained, "a request changed since a release: fix it, or add a row to request-diff-allowlist.json").toEqual([]);
    const stale = ALLOWLIST.filter((entry) => !used.has(entry) && TAGS.includes(entry.tag));
    expect(stale.map((entry) => `${entry.tag} ${entry.case} ${entry.path}`), "allowlist rows that match no difference").toEqual([]);
  });

  it("every allowlist row has a reason and a ref that exists", () => {
    const ids = new Set(Object.keys(DEPRECATIONS));
    for (const entry of ALLOWLIST) {
      expect(entry.reason.length, `${entry.tag} ${entry.path}: a reason`).toBeGreaterThan(10);
      expect(ids.has(entry.ref) || /^#\d+$/.test(entry.ref), `${entry.tag} ${entry.path}: ref "${entry.ref}" is neither a src/deprecations.ts id nor #<pr>`).toBe(true);
      expect(TAGS, `${entry.tag}: no captured release`).toContain(entry.tag);
      expect(REQUEST_CASES.some((c) => caseMatches(entry.case, c.id)), `${entry.case}: matches no case`).toBe(true);
    }
  });
});

describe("request differ", () => {
  const base: RecordedRequest = { url: "http://x/v1/chat/completions", method: "POST", headers: { a: "1" }, body: { model: "m", stream: true, messages: [{ role: "user" }] } };
  it("reports a removed field, a changed value, and an added field, with paths", () => {
    const next = { ...base, body: { model: "m", stream: false, extra: 1, messages: [{ role: "user" }] } };
    const next2 = { ...next, headers: {} };
    expect(diffRequests([base], [next2]).map((d) => `${d.kind} ${d.path}`)).toEqual([
      "added requests[0].body.extra",
      "changed requests[0].body.stream",
      "removed requests[0].headers.a",
    ]);
  });
  it("reports a different request count", () => {
    expect(diffRequests([base], [base, base]).map((d) => d.path)).toEqual(["requests.length"]);
  });
  it("matches an allowlist row by tag, path, and case prefix only", () => {
    const row: AllowedDifference = { tag: "1.1.0", case: "openai-compatible-*", path: "requests[0].body.stream", reason: "x".repeat(12), ref: "#562" };
    const difference = { path: "requests[0].body.stream", kind: "changed" as const, old: true, new: false };
    expect(isAllowed([row], "1.1.0", "openai-compatible-v1/tool/high", difference)).toBe(row);
    expect(isAllowed([row], "1.1.0", "openrouter/tool/high", difference)).toBeUndefined();
    expect(isAllowed([row], "1.0.0", "openai-compatible-v1/tool/high", difference)).toBeUndefined();
    expect(isAllowed([row], "1.1.0", "openai-compatible-v1/tool/high", { ...difference, path: "requests[0].body.model" })).toBeUndefined();
  });
});
