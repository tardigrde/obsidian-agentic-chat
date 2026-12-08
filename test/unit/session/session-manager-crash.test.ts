import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { DataAdapter } from "obsidian";
import { describe, expect, it } from "vitest";
import { ObsidianSessionManager, SessionWriteRegistry } from "../../../src/session/session-manager";
import { crashAtEveryStep } from "../../support/crash-points";
import type { FakeAdapter } from "../../support/fake-adapter";

/** The crash lens on a session rewrite: a restart loads the old or the new transcript, never a broken one. */

const DEFAULTS = { provider: "openrouter", modelId: "x/y", thinkingLevel: "off" as const };
const user = (text: string) => ({ role: "user", content: [{ type: "text", text }], timestamp: 1 }) as AgentMessage;
const manager = (adapter: FakeAdapter) =>
  new ObsidianSessionManager(adapter.asDataAdapter() as DataAdapter, "sessions", "vault:test", new SessionWriteRegistry());

describe("session rewrite under the crash lens", () => {
  for (const renameOverwrites of [true, false]) {
    it(`keeps the old or the new transcript at every crash point (rename overwrites: ${renameOverwrites})`, async () => {
      let sessionPath = "";
      const { steps } = await crashAtEveryStep({
        options: { renameOverwrites },
        prepare: async (adapter) => {
          const sm = manager(adapter);
          sessionPath = (await sm.createSession(DEFAULTS)).path;
          for (const text of ["first", "second", "third"]) await sm.appendMessage(user(text));
        },
        write: async (adapter) => {
          const sm = manager(adapter);
          await sm.loadSession(sessionPath);
          await sm.rewriteMessages([user("first")]);
        },
        check: async (adapter, _step, finished) => {
          const sm = manager(adapter);
          await sm.loadSession(sessionPath);
          const texts = sm.buildSessionContext().messages.map((message) => JSON.stringify((message as { content: unknown }).content));
          const as = (...items: string[]) => items.map((text) => JSON.stringify([{ type: "text", text }]));
          // Mid-write: the old or the new transcript. Finished: the new one.
          expect(finished ? [as("first")] : [as("first"), as("first", "second", "third")]).toContainEqual(texts);
        },
      });
      expect(steps).toBeGreaterThan(1);
    });
  }
});
