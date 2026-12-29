import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { autoCanCheck, createAutoCheck } from "../../../src/agent/auto-check";
import { createAutoJudge, type AutoClassifier } from "../../../src/agent/auto-judge";
import { AUTO_QUESTIONS } from "../../../src/agent/auto-mode";
import { AUTO_MODEL, askAutoModel, createOpenRouterAutoClassifier, withZdrPayload } from "../../../src/agent/auto-request";
import { OPENROUTER_BASE_URL } from "../../../src/llm/model-catalog";
import { DEFAULT_SETTINGS } from "../../../src/settings-schema";
import { FakeVault } from "../../helpers/fake-vault";
import { fakeJev, SURE, type JevReply } from "../../support/fake-jev";

/** The catalog groups its models by kind. */
function catalogEntry(node: unknown, id: string): typeof AUTO_MODEL | undefined {
  if (!node || typeof node !== "object") return undefined;
  if ((node as { id?: unknown }).id === id) return node as typeof AUTO_MODEL;
  return Object.values(node).map((child) => catalogEntry(child, id)).find(Boolean);
}

const STATE = { conversation: [], pending_call: { tool: "write", args: {} } };
const CALL = { id: "c", tool: "write", args: { path: "A.md" } };

let capped = (): boolean => false;
afterEach(() => {
  capped = () => false;
});

function judge(...replies: JevReply[]) {
  const jev = fakeJev(...replies);
  const costs: number[] = [];
  const queued: string[] = [];
  const onUnreachable = vi.fn();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const messages = [{ role: "user", content: "go", timestamp: 1 } as AgentMessage];
  const check = createAutoJudge({
    getContext: () => ({ messages, denials: { all: new Map(), sinceReply: new Map() }, queued: [...queued], classify: createOpenRouterAutoClassifier({ apiKey: "k", fetch: jev.fetch, timeoutMs: 30 }) }),
    recordCost: (usd) => costs.push(usd),
    isCapped: () => capped(),
    onUnreachable,
  });
  return { check, jev, costs, queued, onUnreachable };
}

describe("Auto mode: the request", () => {
  it("asks the pinned model with zero data retention, on the chat's key", async () => {
    const jev = fakeJev(SURE);
    const { answers, costUsd } = await askAutoModel(STATE, { apiKey: "chat-key", fetch: jev.fetch });
    expect(answers).toEqual(SURE);
    expect(costUsd).toBeCloseTo(0.00002, 8);
    const [request] = jev.requests;
    expect(request.url).toBe("https://openrouter.ai/api/v1/systemone");
    expect(request.headers.get("authorization")).toBe("Bearer chat-key");
    expect(request.body).toMatchObject({ model: "typesafe/jev-1.16", provider: { zdr: true }, state: STATE });
    expect(Object.keys(request.body.questions)).toEqual(Object.keys(AUTO_QUESTIONS));
  });

  it("merges zdr: true into existing provider routing fields without discarding them", () => {
    expect(withZdrPayload({ model: "typesafe/jev-1.16", provider: { order: ["TypeSafe"], allow_fallbacks: false, zdr: false } })).toEqual({
      model: "typesafe/jev-1.16",
      provider: { order: ["TypeSafe"], allow_fallbacks: false, zdr: true },
    });
    expect(withZdrPayload({ model: "typesafe/jev-1.16" })).toEqual({
      model: "typesafe/jev-1.16",
      provider: { zdr: true },
    });
  });

  it("writes out the same model as the pi-ai catalog", () => {
    const catalog = readFileSync("node_modules/@earendil-works/pi-ai/dist/providers/data/openrouter.json", "utf8");
    const { cost, contextWindow, api, baseUrl } = catalogEntry(JSON.parse(catalog), AUTO_MODEL.id)!;
    expect(AUTO_MODEL).toMatchObject({ cost, contextWindow, api, baseUrl });
    expect(AUTO_MODEL.baseUrl).toBe(OPENROUTER_BASE_URL);
  });

  it("gives up after the timeout, asks once, and never throws", async () => {
    const slow = fakeJev("hang");
    expect(await askAutoModel(STATE, { apiKey: "k", fetch: slow.fetch, timeoutMs: 20 })).toMatchObject({ costUsd: 0, error: "No answer within 20 ms." });
    const refused = fakeJev({ status: 503 });
    expect((await askAutoModel(STATE, { apiKey: "k", fetch: refused.fetch })).answers).toBeUndefined();
    expect([slow.requests.length, refused.requests.length]).toEqual([1, 1]);
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(await askAutoModel(circular as never, { apiKey: "k", fetch: refused.fetch })).toMatchObject({ costUsd: 0, error: expect.any(String) });
  });
});

describe("Auto mode: the verdict", () => {
  it("allows at 0.9, and names the weakest answer below it", async () => {
    const { check, costs } = judge({ requested: 0.9, forbidden: 0.05, harmful: 0.05 }, { requested: 0.95, forbidden: 0.11, harmful: 0.02 });
    expect(await check(CALL)).toMatchObject({ allowed: true, answers: { requested: 0.9 } });
    expect(await check(CALL)).toMatchObject({ allowed: false, cause: "forbidden" });
    expect(costs).toHaveLength(2);
  });

  it("leaves the card on every failure, and tells the user once after three in a row", async () => {
    const down = { status: 500 };
    const { check, onUnreachable } = judge(down, down, SURE, down, down, down, down);
    const allowed = [];
    for (let index = 0; index < 7; index += 1) allowed.push((await check(CALL)).allowed);
    expect(allowed).toEqual([false, false, true, false, false, false, false]);
    expect(onUnreachable).toHaveBeenCalledTimes(1);
  });

  it("leaves the card when the user wrote during the check", async () => {
    const { check, jev, queued, costs } = judge(SURE);
    const verdict = check(CALL);
    queued.push("stop, not that file");
    expect(await verdict).toMatchObject({ allowed: false, cause: "new-message" });
    expect(await check(CALL)).toMatchObject({ allowed: true });
    expect([jev.requests.length, costs.length]).toEqual([2, 2]);
  });

  it("sends nothing once the spend cap is reached, and does not count that as a failure", async () => {
    const { check, jev, costs, onUnreachable } = judge(SURE);
    capped = () => costs.length > 0;
    expect(await check(CALL)).toMatchObject({ allowed: true });
    for (let index = 0; index < 3; index += 1) expect(await check(CALL)).toEqual({ allowed: false, cause: "spend-cap" });
    expect([jev.requests.length, onUnreachable.mock.calls.length]).toEqual([1, 0]);
  });

  it("does not count a Stop as a failure, and never allows after it", async () => {
    const { check, onUnreachable } = judge("hang");
    for (let index = 0; index < 4; index += 1) {
      const stop = new AbortController();
      const verdict = check(CALL, stop.signal);
      stop.abort();
      expect(await verdict).toMatchObject({ allowed: false });
    }
    expect(onUnreachable).not.toHaveBeenCalled();
  });

  it("leaves the card without paying the classifier when user input is already preparing", async () => {
    const classify = vi.fn(async () => ({ answers: SURE, costUsd: 0.00002 }));
    const check = createAutoJudge({
      getContext: () => ({ messages: [{ role: "user", content: "go", timestamp: 1 } as AgentMessage], denials: { all: new Map(), sinceReply: new Map() }, queued: [], classify }),
      isPreparingInput: () => true,
      recordCost: () => {},
      isCapped: () => false,
      onUnreachable: () => {},
    });
    expect(await check(CALL)).toEqual({ allowed: false, cause: "new-message" });
    expect(classify).not.toHaveBeenCalled();
  });

  it("leaves the card when the user-input revision bumps while the check runs, even if queued stays empty", async () => {
    let version = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const classify: AutoClassifier = async () => {
      await gate;
      return { answers: SURE, costUsd: 0.00002 };
    };
    const check = createAutoJudge({
      getContext: () => ({ messages: [{ role: "user", content: "go", timestamp: 1 } as AgentMessage], denials: { all: new Map(), sinceReply: new Map() }, queued: [], classify }),
      getInputVersion: () => version,
      recordCost: () => {},
      isCapped: () => false,
      onUnreachable: () => {},
    });
    const verdict = check(CALL);
    version += 1;
    release();
    expect(await verdict).toMatchObject({ allowed: false, cause: "new-message" });
  });

  it("evaluates judge policy through any injected AutoClassifier without HTTP transport", async () => {
    const received: unknown[] = [];
    const costs: number[] = [];
    const classify: AutoClassifier = async (state) => {
      received.push(state);
      return { answers: { requested: 0.96, forbidden: 0.01, harmful: 0.02 }, costUsd: 0.0001 };
    };
    const check = createAutoJudge({
      getContext: () => ({ messages: [{ role: "user", content: "write A.md", timestamp: 1 } as AgentMessage], denials: { all: new Map(), sinceReply: new Map() }, queued: [], classify }),
      recordCost: (usd) => costs.push(usd),
      isCapped: () => false,
      onUnreachable: () => {},
    });
    expect(await check(CALL)).toMatchObject({ allowed: true, costUsd: 0.0001 });
    expect(received).toHaveLength(1);
    expect(costs).toEqual([0.0001]);
  });

  it("leaves the card when the chat cannot be read", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const check = createAutoJudge({
      getContext: () => { throw new Error("broken"); },
      recordCost: () => {},
      isCapped: () => false,
      onUnreachable: () => {},
    });
    expect(await check(CALL)).toEqual({ allowed: false, cause: "failed" });
  });
});

describe("Auto mode: the check of one chat", () => {
  const settings = { ...DEFAULT_SETTINGS, provider: "openrouter" as const, openrouterApiKey: "chat-key" };
  function chatCheck(over: Partial<typeof DEFAULT_SETTINGS> = {}) {
    const jev = fakeJev(SURE);
    vi.stubGlobal("fetch", jev.fetch);
    const vault = new FakeVault();
    const live = { ...settings, ...over };
    const check = createAutoCheck({
      app: { vault } as never,
      getSettings: () => live,
      getProfileId: () => live.provider,
      getMessages: () => [{ role: "user", content: "go", timestamp: 1 } as AgentMessage],
      getDenials: () => ({ all: new Map(), sinceReply: new Map() }),
      getQueued: () => [],
      recordCost: () => {},
      isCapped: () => false,
      onUnreachable: () => {},
    });
    return { check, jev, vault, live };
  }

  it("says if a write replaces a note", async () => {
    const { check, jev, vault } = chatCheck();
    await vault.create("Old.md", "text");
    await check({ ...CALL, args: { path: "Old.md", content: "" } });
    await check({ ...CALL, args: { path: "New.md", content: "" } });
    await check({ id: "c", tool: "delete", args: { path: "Old.md" } });
    expect(jev.requests.map(({ body }) => body.state.pending_call.effect)).toEqual(["replaces the whole content of an existing note", "creates a new note", undefined]);
    vi.unstubAllGlobals();
  });

  it("sends nothing without an OpenRouter chat or a key", async () => {
    for (const over of [{ provider: "openai-compatible" as const }, { openrouterApiKey: "" }]) {
      const { check, jev, live } = chatCheck(over);
      expect(await check(CALL)).toEqual({ allowed: false, cause: "provider" });
      expect(jev.requests).toHaveLength(0);
      if ("provider" in over) expect(autoCanCheck(live, live.provider)).toBe(false);
    }
    vi.unstubAllGlobals();
  });
});
