import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { isDeepStrictEqual } from "node:util";
import { ObsidianSessionManager, SessionWriteRegistry } from "../../src/session/session-manager";
import { FakeAdapter } from "../support/fake-adapter";

/**
 * The upgrade oracle for one session file (plan B4): HEAD loads it, appends a
 * message, and rewinds to the loaded transcript, all in memory. Every entry
 * that is not rebuilt by the rewrite must still be in the file with the same
 * content, and the transcript must be the one that was loaded. Used by
 * test/acceptance/upgrade-fixtures.test.ts and by `npm run check:real-sessions` (a local
 * check over a real vault that never writes to it).
 */

/** The entry types a rewrite builds again (ids and parents change). */
const REBUILT = new Set(["session", "message", "compaction", "model_change", "thinking_level_change", "session_info", "tab_label"]);

export interface SurvivalReport {
  /** Entries before the write, by type. */
  types: Record<string, number>;
  messages: number;
  /** Types of the non-rebuilt entries that the write lost. */
  lost: string[];
  transcriptKept: boolean;
}

function parse(text: string): Array<Record<string, unknown>> {
  return text
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function body(entry: Record<string, unknown>): string {
  const { id: _id, parentId: _parentId, ...rest } = entry;
  return JSON.stringify(rest);
}

export async function checkSessionSurvivesWrite(content: string): Promise<SurvivalReport> {
  const file = "sessions/session.jsonl";
  const adapter = new FakeAdapter();
  await adapter.mkdir("sessions");
  await adapter.write(file, content);
  const manager = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:check", new SessionWriteRegistry());
  await manager.loadSession(file);
  const original: AgentMessage[] = manager.buildSessionContext().messages;

  await manager.appendMessage({ role: "user", content: [{ type: "text", text: "a new question" }], timestamp: 2 } as AgentMessage);
  await manager.rewriteMessages(original);

  const before = parse(content);
  const after = new Set(parse((await adapter.read(file)) ?? "").map(body));
  const types: Record<string, number> = {};
  for (const entry of before) types[String(entry.type)] = (types[String(entry.type)] ?? 0) + 1;
  return {
    types,
    messages: original.length,
    lost: before.filter((entry) => !REBUILT.has(String(entry.type)) && !after.has(body(entry))).map((entry) => String(entry.type)),
    transcriptKept: isDeepStrictEqual(manager.buildSessionContext().messages, original),
  };
}
