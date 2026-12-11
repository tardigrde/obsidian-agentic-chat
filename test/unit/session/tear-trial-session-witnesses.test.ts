import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { buildSessionContext, parseSessionEntries, type SessionEntry } from "../../../src/session/jsonl";
import { ObsidianSessionManager, SessionWriteRegistry } from "../../../src/session/session-manager";
import { FakeAdapter } from "../../support/fake-adapter";

/**
 * Tear trial, phase 2 (2026-12-11): session witnesses from the slice and
 * stress-test reports. Each it.fails case was verified live on current
 * code (probe or direct run) and flips loud when the bug is fixed.
 * Remove .fails per case as fixes land; see docs/development/tear-trial.md.
 */

const DEFAULTS = { provider: "openrouter", modelId: "x/y", thinkingLevel: "off" as const };

function user(text: string): AgentMessage {
  return { role: "user", content: [{ type: "text", text }], timestamp: 1 } as AgentMessage;
}

function textsOf(messages: AgentMessage[]): string[] {
  return messages.map((message) => {
    const blocks = message.content as Array<{ text?: string }>;
    return blocks.map((block) => block.text ?? "").join("");
  });
}

/** Obsidian desktop rename refusal, copied from session-multi-instance.test.ts. */
function refuseOverwrite(adapter: FakeAdapter): void {
  const rename = adapter.rename.bind(adapter);
  adapter.rename = async (from, to) => {
    if (adapter.files.has(to)) throw new Error("Destination file already exists!");
    return rename(from, to);
  };
}

function twoWriters(overwrite: boolean) {
  const adapter = new FakeAdapter();
  if (!overwrite) refuseOverwrite(adapter);
  const data = adapter.asDataAdapter();
  const registry = new SessionWriteRegistry();
  const tabA = new ObsidianSessionManager(data, "sessions", "vault:test", registry);
  const tabB = new ObsidianSessionManager(data, "sessions", "vault:test", registry);
  return { adapter, tabA, tabB };
}

async function freshLoad(adapter: FakeAdapter, path: string) {
  const fresh = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
  const info = await fresh.loadSession(path);
  return { info, texts: textsOf(fresh.buildSessionContext().messages) };
}

describe.each([
  ["rename overwrites", true],
  ["rename refuses an existing target", false],
])("two writers on one session file, %s (tear trial witnesses)", (_mode, overwrite) => {
  // Live bug B1 case 1: B renames a path it never loaded (disk append);
  // A's rewrite rebuilds from stale in-memory entries and loses the name.
  it.fails("a rename by another tab survives this tab's rewrite", async () => {
    const { adapter, tabA, tabB } = twoWriters(overwrite);
    const info = await tabA.createSession(DEFAULTS);
    await tabA.appendMessage(user("first"));
    await tabB.renameSession(info.path, "Renamed elsewhere");
    await tabA.rewriteMessages([user("rewound")]);
    const loaded = await freshLoad(adapter, info.path);
    expect(loaded.info.name).toBe("Renamed elsewhere");
    expect(loaded.texts).toEqual(["rewound"]);
  });

  // Live bug B1 case 2 (worst case): B loaded the old chain, A rewrote it
  // (new ids), B's rename appends under the missing old leaf. Fresh load
  // walks from that orphan and the whole transcript vanishes from context.
  it.fails("a stale tab's rename append does not empty the transcript", async () => {
    const { adapter, tabA, tabB } = twoWriters(overwrite);
    const info = await tabA.createSession(DEFAULTS);
    await tabA.appendMessage(user("first"));
    await tabB.loadSession(info.path);
    await tabA.rewriteMessages([user("rewound")]);
    await tabB.renameSession(info.path, "Stale name");
    const loaded = await freshLoad(adapter, info.path);
    expect(loaded.texts).toEqual(["rewound"]);
  });

  // Live bug B1 case 3: A's append is gated in flight, B deletes the
  // session, the gate opens: the file reappears headerless and lists as
  // unreadable instead of staying deleted.
  it.fails("a late append after another tab's delete does not resurrect a ghost file", async () => {
    const { adapter, tabA, tabB } = twoWriters(overwrite);
    const info = await tabA.createSession(DEFAULTS);
    await tabA.appendMessage(user("first"));

    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const append = adapter.append.bind(adapter);
    let gated = false;
    adapter.append = async (path, data) => {
      if (!gated && path === info.path) {
        gated = true;
        await gate;
      }
      return append(path, data);
    };

    const pending = tabA.appendMessage(user("late"));
    await tabB.deleteSession(info.path);
    release?.();
    await pending;
    adapter.append = append;

    expect(adapter.files.has(info.path)).toBe(false);
  });
});

describe("continueRecentSession race (tear trial witness)", () => {
  // Live bug B3: the newest session vanishes between list and load
  // (deleted or being replaced in another tab). continueRecentSession
  // rethrows ENOENT instead of falling through to the older session.
  it.fails("falls through to the older session when the newest vanishes mid-load", async () => {
    const adapter = new FakeAdapter();
    const data = adapter.asDataAdapter();
    const older = new ObsidianSessionManager(data, "sessions", "vault:test", new SessionWriteRegistry());
    const olderInfo = await older.createSession(DEFAULTS);
    await older.appendMessage(user("older"));
    const newer = new ObsidianSessionManager(data, "sessions", "vault:test", new SessionWriteRegistry());
    const newerInfo = await newer.createSession(DEFAULTS);
    await newer.appendMessage(user("newer"));

    // Deterministic newest-first ordering despite same-millisecond creates.
    const stat = adapter.stat.bind(adapter);
    adapter.stat = async (path: string) => {
      const found = await stat(path);
      if (!found) return found;
      return { ...found, mtime: path === newerInfo.path ? Date.now() + 10_000 : Date.now() - 10_000 };
    };
    const read = adapter.read.bind(adapter);
    const reads = new Map<string, number>();
    adapter.read = async (path: string) => {
      const count = (reads.get(path) ?? 0) + 1;
      reads.set(path, count);
      if (path === newerInfo.path && count >= 2) throw new Error(`Not found: ${path}`);
      return read(path);
    };

    const recovering = new ObsidianSessionManager(data, "sessions", "vault:test", new SessionWriteRegistry());
    const info = await recovering.continueRecentSession(DEFAULTS);
    expect(info.path).toBe(olderInfo.path);
  });
});

describe("checkpoint slimming (tear trial witness)", () => {
  // Live bug B4: a create checkpoint (before: null) marks the path seen, so
  // the first real body is slimmed away and undo after reload would have
  // only the summary. Verified by probe 2026-12-11.
  it.fails("the first non-null before body per path is kept in full", async () => {
    const adapter = new FakeAdapter();
    const sm = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    const info = await sm.createSession(DEFAULTS);
    const checkpoint = (id: string, before: string | null) =>
      sm.appendFileCheckpoint({
        version: 1,
        id,
        toolCallId: id,
        toolName: "write",
        createdAt: "2026-12-08T10:00:00.000Z",
        entries: [{ kind: "content", path: "A.md", before }],
      });
    await checkpoint("cp-1", null);
    await checkpoint("cp-2", "created-body");

    const entries = parseSessionEntries(adapter.files.get(info.path) ?? "").filter((e) => e.type === "file_checkpoint");
    const befores = entries.map((e) => (e.checkpoint.entries[0] as { before: string | null }).before);
    expect(befores).toEqual([null, "created-body"]);
  });
});

describe("malformed JSONL graph (tear trial witness)", () => {
  // Live bug B5 (missing-parent half; the cycle half hangs and is documented
  // in the trial doc, not asserted here): a missing parent silently drops
  // every entry before the break from the model context.
  it.fails("a missing parent does not silently drop earlier messages", () => {
    const header: SessionEntry = {
      type: "session",
      version: 1,
      id: "h",
      timestamp: "2026-12-08T10:00:00.000Z",
      cwd: "vault:test",
    };
    const message = (id: string, parentId: string | null, text: string): SessionEntry =>
      ({
        type: "message",
        id,
        parentId,
        timestamp: "2026-12-08T10:00:00.000Z",
        message: user(text),
      }) as SessionEntry;
    const entries = [header, message("m1", "h", "one"), message("m2", "gone", "two"), message("m3", "m2", "three")];
    const context = buildSessionContext(entries, "m3");
    expect(textsOf(context.messages)).toContain("one");
  });
});
