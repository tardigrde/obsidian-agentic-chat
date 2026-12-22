import { browser, expect } from "@wdio/globals";
import { describe, it } from "mocha";
import type { E2ECodemodeProbe } from "../../../src/agent/e2e-stream";

/**
 * The script worker in the real app, started from plugin code: Obsidian's CSP
 * allows the Blob worker (probe P0-1), a stuck regular expression ends by
 * terminate while the main thread keeps running (P0-2, I-6), and a program
 * reaches nothing but its declared tools (I-7). Its own file: a failure here
 * can freeze a worker.
 */

type ProbeWindow = Window & { __AGENTIC_CHAT_E2E_CODEMODE__?: E2ECodemodeProbe };

describe("codemode worker in the real app", () => {
  it("is available and runs a program from plugin code in a Blob worker (P0-1)", async () => {
    const report = await browser.executeObsidian(async () => {
      const probe = (window as ProbeWindow).__AGENTIC_CHAT_E2E_CODEMODE__;
      if (!probe) throw new Error("the e2e build has no codemode probe");
      const started = performance.now();
      const outcome = await probe.run(
        `const r = await tools.read({ path: "Notes/a.md" });
         return { tool: r.tool, path: r.args.path, day: new Date(Date.UTC(2026, 0, 2)).toISOString().slice(0, 10), sum: [1, 2, 3].reduce((a, b) => a + b, 0) }`,
        ["read"],
      );
      return { availability: probe.availability(), outcome, ms: Math.round(performance.now() - started) };
    });
    expect(report.availability).toEqual({ available: true });
    // Gate M-3: a worker starts and runs a small program in at most 1.5 s.
    expect(report.ms).toBeLessThan(1_500);
    expect(report.outcome.status).toBe("ok");
    expect(report.outcome.value).toEqual({ tool: "read", path: "Notes/a.md", day: "2026-01-02", sum: 6 });
  });

  it("drops the Node, network, storage, and worker globals in the real worker, behind the interpreter", async () => {
    const left = await browser.executeObsidian(async () => {
      const probe = (window as ProbeWindow).__AGENTIC_CHAT_E2E_CODEMODE__;
      if (!probe) throw new Error("the e2e build has no codemode probe");
      // Obsidian desktop gives every worker Node: without the lockdown, require("fs") works here.
      return probe.globals([
        "require", "process", "module", "global", "fetch", "XMLHttpRequest", "WebSocket", "EventSource", "FontFace", "importScripts",
        "indexedDB", "caches", "webkitRequestFileSystem", "navigator", "BroadcastChannel", "Worker", "setTimeout",
      ]);
    });
    // setTimeout proves the probe read a live worker scope; the engine needs it.
    expect(left).toEqual(["setTimeout"]);
  });

  it("ends a catastrophic regular expression by terminate while a main-thread timer ticks (P0-2)", async () => {
    const report = await browser.executeObsidian(async () => {
      const probe = (window as ProbeWindow).__AGENTIC_CHAT_E2E_CODEMODE__;
      if (!probe) throw new Error("the e2e build has no codemode probe");
      let ticks = 0;
      const timer = window.setInterval(() => (ticks += 1), 50);
      const started = performance.now();
      const outcome = await probe.run(`return /(a+)+$/.test("a".repeat(28) + "b")`, [], 2_000);
      const ms = Math.round(performance.now() - started);
      window.clearInterval(timer);
      return { status: outcome.status, ms, ticks };
    });
    expect(report.status).toBe("timeout");
    // The watchdog (2 s) plus the grace time (1 s), with room for a slow CI machine.
    expect(report.ms).toBeGreaterThanOrEqual(2_900);
    expect(report.ms).toBeLessThan(5_000);
    // A frozen main thread would not tick at all; 50 ms ticks over ~3 s give about 60.
    expect(report.ticks).toBeGreaterThan(30);
  });

  it("gives a program in the worker no ambient authority and no undeclared tool (I-7, I-3)", async () => {
    const outcome = await browser.executeObsidian(async () => {
      const probe = (window as ProbeWindow).__AGENTIC_CHAT_E2E_CODEMODE__;
      if (!probe) throw new Error("the e2e build has no codemode probe");
      return probe.run(
        `let undeclared = "";
         try { await tools.write({ path: "x.md", content: "x" }); } catch (e) { undeclared = e.message; }
         let dynamic = "ran";
         try { Function("return 1")(); } catch { dynamic = "blocked"; }
         const typeofs = [typeof fetch, typeof importScripts, typeof postMessage, typeof self, typeof XMLHttpRequest, typeof WebSocket,
                          typeof indexedDB, typeof caches, typeof navigator, typeof location, typeof Worker, typeof globalThis,
                          typeof window, typeof document, typeof setTimeout, typeof process, typeof WebAssembly, typeof eval];
         return { undeclared, dynamic, typeofs }`,
        ["read"],
      );
    });
    expect(outcome.status).toBe("ok");
    const value = outcome.value as { undeclared: string; dynamic: string; typeofs: string[] };
    expect(value.undeclared).toBe("NotDeclared: tools.write is not in this script's tools list.");
    expect(value.dynamic).toBe("blocked");
    expect(value.typeofs).toHaveLength(18);
    expect(new Set(value.typeofs)).toEqual(new Set(["undefined"]));
  });
});
