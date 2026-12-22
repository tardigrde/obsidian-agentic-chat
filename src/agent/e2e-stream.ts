import type { StreamFn } from "@earendil-works/pi-agent-core";
import { codemodeAvailability } from "../codemode/availability";
import WORKER_SOURCE from "codemode-worker-source";
import { createBlobWorker, runScript, type ScriptRunOutcome } from "../codemode/script-runner";
import type { Availability } from "../experiments";
import {
  createReplayStreamController,
  type ReplayStreamCall,
  type ReplayTurn,
} from "./replay-stream";

export type E2EStreamTurn = ReplayTurn;

export interface E2EStreamTarget {
  __AGENTIC_CHAT_E2E_TURNS__?: E2EStreamTurn[];
  __AGENTIC_CHAT_E2E_CALLS__?: number;
  __AGENTIC_CHAT_E2E_CALL_LOG__?: ReplayStreamCall[];
  /** Set true to finish a scripted `hold` turn. */
  __AGENTIC_CHAT_E2E_RELEASE__?: boolean;
}

export interface E2EStreamOptions {
  enabled: boolean;
  target?: E2EStreamTarget;
}

/** The worker spec's handle on the real runner: a host call echoes its tool and arguments. */
export interface E2ECodemodeProbe {
  availability(): Availability;
  run(source: string, toolNames: string[], timeoutMs?: number): Promise<ScriptRunOutcome>;
  /** The names that a started script worker still has as globals. */
  globals(names: string[]): Promise<string[]>;
}

declare global {
  interface Window extends E2EStreamTarget {
    __AGENTIC_CHAT_E2E_CODEMODE__?: E2ECodemodeProbe;
    /** Internal WDIO-only hook for scripted model turns; inert unless a spec sets it before opening chat. */
    __AGENTIC_CHAT_E2E_TURNS__?: E2EStreamTurn[];
    __AGENTIC_CHAT_E2E_CALLS__?: number;
    __AGENTIC_CHAT_E2E_CALL_LOG__?: ReplayStreamCall[];
  }
}

function getWindowE2ETarget(): E2EStreamTarget | undefined {
  return typeof window === "undefined" ? undefined : window;
}

/**
 * The window is the single source of truth: every call reads the current
 * queue and call counter. A spec can install a fresh queue per test, and two
 * chat tabs share one counter instead of each keeping its own index (#393 T12).
 * A service only uses this hook when a queue exists at its creation; otherwise
 * it talks to the real provider (live specs).
 */
export function createWindowE2EStreamFn(options: E2EStreamOptions): StreamFn | undefined {
  if (!options.enabled) return undefined;

  const target = options.target ?? getWindowE2ETarget();
  if (!target || !Array.isArray(target.__AGENTIC_CHAT_E2E_TURNS__)) return undefined;
  target.__AGENTIC_CHAT_E2E_CALLS__ = Math.max(0, target.__AGENTIC_CHAT_E2E_CALLS__ ?? 0);
  target.__AGENTIC_CHAT_E2E_CALL_LOG__ ??= [];

  const streamFn: StreamFn = (model, context, streamOptions) => {
    const controller = createReplayStreamController(target.__AGENTIC_CHAT_E2E_TURNS__ ?? [], {
      missingTurn: "error",
      initialTurnIndex: Math.max(0, target.__AGENTIC_CHAT_E2E_CALLS__ ?? 0),
      onCall: (call) => {
        target.__AGENTIC_CHAT_E2E_CALLS__ = call.index + 1;
        (target.__AGENTIC_CHAT_E2E_CALL_LOG__ ??= []).push(call);
      },
      waitForRelease: async () => {
        while (!target.__AGENTIC_CHAT_E2E_RELEASE__) {
          await new Promise<void>((resolve) => window.setTimeout(resolve, 25));
        }
      },
    });
    return controller.streamFn(model, context, streamOptions);
  };
  return streamFn;
}

/**
 * The e2e wiring of one chat service: the scripted stream, when a spec queued
 * turns, and whether the loop guard is off. Only a scripted run turns it off
 * (a script may repeat a tool batch on purpose); a live eval keeps it, like a
 * user build (#541: without it a live eval ran 141 identical searches).
 */
export function e2eAgentWiring(options: E2EStreamOptions): { streamFn: StreamFn | undefined; loopGuardDisabled: boolean } {
  const streamFn = createWindowE2EStreamFn(options);
  return { streamFn, loopGuardDisabled: streamFn !== undefined };
}

/** Expose the script runner to the e2e worker spec (codemode-worker.e2e.ts). */
export function installE2ECodemodeProbe(options: { enabled: boolean }): void {
  if (!options.enabled || typeof window === "undefined") return;
  window.__AGENTIC_CHAT_E2E_CODEMODE__ = {
    availability: () => codemodeAvailability(),
    globals: (names) =>
      new Promise((resolve) => {
        // The real worker bundle, then one line that reads its global scope after it started.
        const { worker, revoke } = createBlobWorker(`${WORKER_SOURCE}\n;self.postMessage({ left: ${JSON.stringify(names)}.filter((name) => name in self) });`);
        worker.addEventListener("message", (event) => {
          const left = (event.data as { left?: string[] }).left;
          if (!left) return;
          worker.terminate();
          revoke();
          resolve(left);
        });
      }),
    run: (source, toolNames, timeoutMs) =>
      runScript({ source, toolNames, timeoutMs, hostCall: async (tool, args) => ({ ok: true, value: { tool, args } }) }),
  };
}
