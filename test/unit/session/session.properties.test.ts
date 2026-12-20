import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { buildSummaryMessage } from "../../../src/agent/compaction";
import { parseSessionEntries } from "../../../src/session/jsonl";
import { ObsidianSessionManager, SessionWriteRegistry } from "../../../src/session/session-manager";
import { FakeAdapter } from "../../support/fake-adapter";

/**
 * Property: a session file stays whole through any mix of appends, rewrites,
 * compactions, a failed write and a second instance. Fixed seed and run count keep
 * it the same on every machine; change the seed to explore.
 */

const SEED = 20261208;

describe("session: a rewrite keeps every entry that is not transcript", () => {
  const SIDE = ["file_checkpoint", "diagnostics", "future_entry"] as const;
  const user = (text: string): AgentMessage => ({ role: "user", content: [{ type: "text", text }], timestamp: 1 }) as AgentMessage;
  const DEFAULTS = { provider: "openrouter", modelId: "x/y", thinkingLevel: "off" as const };
  // A script of steps: add a message, add a side entry, rewrite to the last k messages, compact, crash
  // a write, add a message from a second instance, or reload.
  const step = fc.oneof(
    fc.record({ op: fc.constant("message" as const), text: fc.string({ minLength: 1, maxLength: 8 }) }),
    fc.record({ op: fc.constant("side" as const), kind: fc.constantFrom(...SIDE) }),
    fc.record({ op: fc.constant("rewrite" as const), keep: fc.nat(5) }),
    fc.record({ op: fc.constant("reload" as const) }),
    fc.record({ op: fc.constant("compact" as const), keep: fc.nat(5) }),
    fc.record({ op: fc.constant("crash" as const), keep: fc.nat(5) }),
    fc.record({ op: fc.constant("second-instance" as const), text: fc.string({ minLength: 1, maxLength: 8 }) }),
  );

  it("after any mix of appends, rewrites, and reloads, every side entry is still in the file exactly once", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(step, { maxLength: 14 }), async (script) => {
        const adapter = new FakeAdapter();
        const data = adapter.asDataAdapter();
        const registry = new SessionWriteRegistry();
        const sm = new ObsidianSessionManager(data, "sessions", "vault:prop", registry);
        const info = await sm.createSession(DEFAULTS);
        // What the model must see: an optional summary, then the kept messages.
        let summary: AgentMessage | undefined;
        let body: AgentMessage[] = [];
        let sideCount = 0;
        let compactions = 0;
        const plain = (list: AgentMessage[]) => JSON.parse(JSON.stringify(list)) as unknown;
        for (const item of script) {
          if (item.op === "message") {
            body.push(user(item.text));
            await sm.appendMessage(body[body.length - 1] as AgentMessage);
          } else if (item.op === "side") {
            sideCount += 1;
            if (item.kind === "file_checkpoint") {
              await sm.appendFileCheckpoint({ version: 1, id: `cp-${sideCount}`, toolCallId: `c${sideCount}`, toolName: "write", createdAt: "2026-12-08T10:00:00.000Z", entries: [{ kind: "content", path: "A.md", before: `body-${sideCount}` }] });
            } else if (item.kind === "diagnostics") {
              await sm.appendDiagnostics({ code: `d-${sideCount}`, count: sideCount });
            } else {
              const lines = (adapter.files.get(info.path) ?? "").trimEnd().split("\n");
              const leaf = (JSON.parse(lines.at(-1) ?? "{}") as { id: string }).id;
              lines.push(JSON.stringify({ type: "future_entry", id: `fe-${sideCount}`, parentId: leaf, timestamp: "2026-12-08T10:00:00.000Z", payload: { n: sideCount } }));
              adapter.files.set(info.path, `${lines.join("\n")}\n`);
              await sm.loadSession(info.path);
            }
          } else if (item.op === "rewrite") {
            const kept = item.keep === 0 ? [] : body.slice(-item.keep);
            await sm.rewriteMessages([...(summary ? [summary] : []), ...kept]);
            body = kept;
          } else if (item.op === "compact") {
            if (body.length > 0) {
              const k = item.keep % body.length;
              compactions += 1;
              summary = buildSummaryMessage(`summary ${compactions}`, compactions);
              // With an earlier compaction, slot 0 of the context is its summary.
              await sm.appendCompaction(summary, k + (compactions > 1 ? 1 : 0));
              body = body.slice(k);
            }
          } else if (item.op === "crash") {
            // The next write (the rewrite stages a temp file) fails: the file and the model stay as they were.
            const write = adapter.write.bind(adapter);
            let failed = false;
            adapter.write = async (path, data) => {
              if (!failed) {
                failed = true;
                throw new Error("disk");
              }
              return write(path, data);
            };
            const kept = item.keep === 0 ? [] : body.slice(-item.keep);
            await expect(sm.rewriteMessages([...(summary ? [summary] : []), ...kept])).rejects.toThrow("disk");
            adapter.write = write;
            // The failed write left the live manager as it was, before any reload.
            expect(plain(sm.buildSessionContext().messages)).toEqual(plain([...(summary ? [summary] : []), ...body]));
            await sm.loadSession(info.path);
          } else if (item.op === "second-instance") {
            const other = new ObsidianSessionManager(data, "sessions", "vault:prop", registry);
            await other.loadSession(info.path);
            body.push(user(item.text));
            await other.appendMessage(body[body.length - 1] as AgentMessage);
            await sm.loadSession(info.path);
          } else {
            await sm.loadSession(info.path);
          }
          const side = parseSessionEntries(adapter.files.get(info.path) ?? "").filter((entry) => (SIDE as readonly string[]).includes(entry.type));
          expect(side).toHaveLength(sideCount);
          expect(new Set(side.map((entry) => entry.id)).size).toBe(side.length);
          // The transcript the manager loads is the list the script appended, minus what a rewrite or compaction removed.
          const expected = plain([...(summary ? [summary] : []), ...body]);
          expect(plain(sm.buildSessionContext().messages)).toEqual(expected);
          const fresh = new ObsidianSessionManager(data, "sessions", "vault:prop", new SessionWriteRegistry());
          await fresh.loadSession(info.path);
          expect(plain(fresh.buildSessionContext().messages)).toEqual(expected);
        }
      }),
      { numRuns: 60, seed: SEED },
    );
  });
});
