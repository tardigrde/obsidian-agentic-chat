import { describe, expect, it } from "vitest";
import { normalizeOpenAICompatibleApiBaseUrl } from "../../src/llm/models";
import { splitBatchArgs } from "../../scripts/chaos/batch-args";
import { checkQuestion } from "../../scripts/chaos/check-question";
import { explorerUserPrompt, loopVerdict, parseExplorerDecision, type Observation } from "../../scripts/chaos/explorer-core";
import { faultFor, forwardPath, startFaultProxy } from "../../scripts/chaos/fault-proxy";
import { monkeyVerdict, runVerdict } from "../../scripts/chaos/monkey-core";
import { preflightProvider, preflightRequest } from "../../scripts/chaos/preflight";

const chat = (text: string): string => JSON.stringify({ messages: [{ role: "user", content: text }] });

describe("fault proxy (H9)", () => {
  it("fails on the words of the last user message, FLAKY503 once", () => {
    const flaked = new Set<string>();
    expect(faultFor(chat("hello"), flaked)).toBeUndefined();
    expect(faultFor(chat("FAIL429 please"), flaked)).toEqual({ status: 429 });
    expect(faultFor(chat("BADKEY"), flaked)).toEqual({ status: 401 });
    expect(faultFor(chat("FAILNET"), flaked)).toBe("drop");
    expect(faultFor(JSON.stringify({ input: [{ role: "user", content: "FLAKY503" }] }), flaked)).toEqual({ status: 503 });
    expect(faultFor(JSON.stringify({ input: [{ role: "user", content: "FLAKY503" }] }), flaked)).toBeUndefined();
  });

  it("answers an injected fault itself, under the upstream path", async () => {
    const proxy = await startFaultProxy("http://127.0.0.1:9/api/v1");
    try {
      expect(proxy.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/api\/v1$/);
      const reply = await fetch(`${proxy.baseUrl}/chat/completions`, { method: "POST", body: chat("FAIL503") });
      expect(reply.status).toBe(503);
    } finally {
      proxy.close();
    }
  });
});

describe("fault proxy base URL query (#676)", () => {
  it("adds the upstream query to a forwarded request, and lets the request win", () => {
    expect(forwardPath("/api/v1/chat/completions", "?api-version=2")).toBe("/api/v1/chat/completions?api-version=2");
    expect(forwardPath("/x?a=1", "?b=2")).toBe("/x?a=1&b=2");
    expect(forwardPath("/x?b=9", "?b=2")).toBe("/x?b=9");
    expect(forwardPath("/x", "")).toBe("/x");
  });
});

describe("chaos monkey verdict", () => {
  it("a run of two steps is INCONCLUSIVE, not PASS", () => {
    expect(monkeyVerdict([{ status: "ok" }, { status: "ok" }], 0)).toBe("INCONCLUSIVE");
    expect(monkeyVerdict([{ status: "ok" }, { status: "skipped" }, { status: "ok" }, { status: "ok" }], 0)).toBe("PASS");
    expect(monkeyVerdict([{ status: "ok" }], 1)).toBe("FINDINGS");
    expect(monkeyVerdict([], 0)).toBe("INCONCLUSIVE");
  });
});

describe("provider preflight (H5)", () => {
  it("matches the responses suffix in any case, as the plugin does (#676)", () => {
    expect(preflightRequest("https://x.test/v1/Responses", "m").url).toBe("https://x.test/v1/responses");
    expect(preflightRequest("https://x.test/v1/Chat/Completions", "m").url).toBe("https://x.test/v1/chat/completions");
  });

  it("asks the endpoint the plugin will use", () => {
    expect(preflightRequest("https://x.test/v1/", "m").url).toBe("https://x.test/v1/chat/completions");
    expect(preflightRequest("https://x.test/v1/responses", "m").url).toBe("https://x.test/v1/responses");
    // A bare OpenWebUI root gets /api, as in the plugin.
    expect(preflightRequest("https://x.test", "m").url).toBe("https://x.test/api/chat/completions");
  });

  it("builds the same root as the plugin", () => {
    for (const base of ["https://x.test", "https://x.test/", "https://x.test/api", "https://x.test/v1/chat/completions", "https://x.test/v1/responses", "https://x.test/chat/completions"]) {
      const format = /\/responses\/?$/.test(base) ? "responses" : "chat-completions";
      const path = format === "responses" ? "responses" : "chat/completions";
      expect(preflightRequest(base, "m").url, base).toBe(`${normalizeOpenAICompatibleApiBaseUrl(base, format)}/${path}`);
    }
  });

  it("stops at once on a wrong endpoint, and retries an overloaded one", async () => {
    let calls = 0;
    const answer = (status: number) => (async () => (calls++, new Response("", { status }))) as unknown as typeof fetch;
    await expect(preflightProvider("https://x.test/v1", "m", "k", answer(404), 0)).rejects.toThrow("x.test does not answer for model m: HTTP 404");
    expect(calls).toBe(1);
    calls = 0;
    await expect(preflightProvider("https://x.test/v1", "m", "k", answer(503), 0)).rejects.toThrow("HTTP 503");
    expect(calls).toBe(3);
  });
});

describe("explorer (H3, H11, H15, H16)", () => {
  const step = (summary: string) => ({ step: 1, summary, outcome: "clicked" });

  it("may send an empty message, and stop a turn it sends", () => {
    expect(parseExplorerDecision('{"action":"send","text":"  "}')).toMatchObject({ ok: true, decision: { text: "  " } });
    expect(parseExplorerDecision('{"action":"send","text":"hi","stopAfter":3}')).toMatchObject({ ok: true, decision: { stopAfter: 3 } });
  });

  it("is told off for one pair of actions over and over", () => {
    const pair = (count: number) => Array.from({ length: count }, (_, i) => step(i % 2 ? "click tab 2" : "click tab 1"));
    expect(loopVerdict("click tab 1", pair(4)).action).toBe("run");
    expect(loopVerdict("click tab 1", pair(5)).action).toBe("warn");
    expect(loopVerdict("click tab 1", pair(8)).action).toBe("skip");
    expect(loopVerdict("click Settings", pair(8)).action).toBe("run");
  });

  it("sees the status line and the step rows (H12, H14)", () => {
    const observation: Observation = {
      step: 1,
      windows: [],
      chat: { open: true, running: true, composer: "", errorPanels: 0, approvalOpen: false, overflowX: false, lastMessages: [], status: "Retrying 1 of 3", rows: ["explorer running Stop"] },
      vaultFiles: [],
      errors: [],
      signals: [],
      budget: { stepsLeft: 1, secondsLeft: 1, tokensLeft: 1 },
    };
    const prompt = explorerUserPrompt({ charter: "c", memory: "", history: [], observation });
    expect(prompt).toContain('STATUS "Retrying 1 of 3"');
    expect(prompt).toContain("row: explorer running Stop");
  });
});

describe("batch and findings (H1, H7, H18)", () => {
  it("splits its own flags from the run flags", () => {
    expect(splitBatchArgs(["--faults", "--charters", "a,b", "--parallel", "2"], ["x"])).toEqual({ charters: ["a", "b"], parallel: 2, rest: ["--faults"] });
    expect(splitBatchArgs([], ["x"])).toEqual({ charters: ["x"], parallel: 3, rest: [] });
  });

  it("does not pass a run whose miner found something", () => {
    expect(runVerdict({ code: 0 }, "PASS", 8)).toBe("FINDINGS");
    expect(runVerdict({ code: 0 }, "PASS", 0)).toBe("PASS");
    expect(runVerdict({ code: 1 }, "PASS", 0)).toBe("INCONCLUSIVE");
  });

  it("lists every finding for the check, and asks nothing without one", () => {
    expect(checkQuestion([{ dir: "r1", driver: { findings: [] } }])).toBeUndefined();
    const question = checkQuestion([{ dir: "r1", driver: { findings: [{ severity: "S2", message: "stuck", step: "x001" }] }, miner: { findings: [{ title: "lost text" }] } }]);
    expect(question).toContain("[S2]  stuck (run r1, step x001)");
    expect(question).toContain("lost text");
  });
});
