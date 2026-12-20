/**
 * Request capture for the differential N-1 test. NOT part of the HEAD unit
 * suite: `npm run capture:release-fixtures -- <tag> --requests` copies this file
 * and requests-core.ts into a checkout of the tag and runs it with that
 * release's own dependencies, so the saved requests are what the release sent.
 * Use only APIs that every release has; keep a per-tag adapter small and named.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import * as models from "../src/llm/models";
import * as streamRuntime from "../src/agent/stream-runtime";
import * as schema from "../src/settings-schema";
import { REQUEST_CASES, runRequestCase, stubFetch, stubRequestUrl, type RecordedRequest } from "./__release_requests_core";

const requests: RecordedRequest[] = [];

// The release's `openai-compatible` path calls Obsidian's requestUrl.
vi.mock("obsidian", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requestUrl: (request: string | Record<string, unknown>) => stubRequestUrl(requests)(request),
}));

const OUT = process.env.RELEASE_FIXTURE_OUT ?? "";
// The checkout's own version picks the adapter: 1.2+ clamps the stored choice
// to what the model offers, as the plugin does on load.
const VERSION = (JSON.parse(readFileSync("package.json", "utf8")) as { version: string }).version;
const [MAJOR, MINOR] = VERSION.split(".").map(Number);
const CLAMPS_CHOICE = (MAJOR ?? 0) > 1 || ((MAJOR ?? 0) === 1 && (MINOR ?? 0) >= 2);

it("captures the requests of every case", async () => {
  if (!OUT) throw new Error("RELEASE_FIXTURE_OUT is not set");
  vi.stubGlobal("fetch", stubFetch(requests));
  const captured: Record<string, RecordedRequest[]> = {};
  for (const testCase of REQUEST_CASES) {
    captured[testCase.id] = await runRequestCase(testCase, {
      // 1.1: the model comes from the config alone; the stored level is the agent's level.
      // 1.2+: load the stored settings and clamp the choice to what the model offers.
      prepare: CLAMPS_CHOICE
        ? (config, stored) => {
            const loaded = schema.mergeSettings({ provider: config.provider, thinkingLevel: stored } as never);
            const turn = models.resolveTurnModel(config as never, loaded.thinkingLevel);
            return { model: turn.model as unknown as Record<string, unknown>, level: models.agentThinkingLevel(turn.choice) };
          }
        : (config, stored) => ({ model: (models.buildModel as (config: unknown) => Record<string, unknown>)(config), level: stored }),
      AgentStreamRuntime: streamRuntime.AgentStreamRuntime as never,
      defaultSettings: schema.DEFAULT_SETTINGS,
      requests,
    });
    expect(captured[testCase.id].length, `${testCase.id} sent no chat request`).toBeGreaterThan(0);
  }
  mkdirSync(OUT, { recursive: true });
  writeFileSync(path.join(OUT, "requests.json"), `${JSON.stringify(captured, null, 2)}\n`);
});
