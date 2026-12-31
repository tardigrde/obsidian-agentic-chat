import { describe, expect, it } from "vitest";
import { KEPT_TYPE, lostKept, startSessions, startState } from "../../scripts/chaos/start-state";
import { buildSessionContext, parseSessionEntries } from "../../src/session/jsonl";

describe("chaos start states", () => {
  it("opens another saved conversation for another seed, with full tabs on one", () => {
    expect([1, 2, 3].map((seed) => startState(seed).open)).toEqual(["long", "compacted", "short"]);
    expect([1, 2, 3].map((seed) => startState(seed).fullTabs)).toEqual([false, true, false]);
  });

  it("runs one seed in four in the phone layout, and not the score's seeds", () => {
    expect([1, 2, 3, 4, 7].map((seed) => startState(seed).phone)).toEqual([false, false, true, false, true]);
  });

  it("writes conversations the plugin reads, the one to open last", () => {
    const sessions = startSessions("obsidian-vault:v", "compacted");
    expect(sessions.map((session) => session.name)).toEqual(["short", "long", "compacted"]);
    for (const session of sessions) {
      const entries = parseSessionEntries(session.text);
      expect(entries).toHaveLength(session.text.trim().split("\n").length);
      expect(entries.some((entry) => (entry as { type: string }).type === KEPT_TYPE)).toBe(true);
      expect(buildSessionContext(entries).messages.length).toBeGreaterThan(1);
    }
    const [, long, compacted] = sessions.map((session) => buildSessionContext(parseSessionEntries(session.text)).messages);
    expect(long).toHaveLength(48);
    // The summary, then the last two exchanges.
    expect(compacted).toHaveLength(5);
  });

  it("reports data of a saved conversation that is gone while its file is there", () => {
    const sessions = startSessions("obsidian-vault:v", "long");
    const files = sessions.map(({ file, text }) => ({ file, text }));
    expect(lostKept(files, sessions)).toEqual([]);
    // A deleted conversation takes its data with it.
    expect(lostKept(files.slice(1), sessions)).toEqual([]);
    const torn = files.map((entry) => ({ ...entry, text: entry.text.split("\n").filter((line) => !line.includes(KEPT_TYPE)).join("\n") }));
    expect(lostKept(torn, sessions)).toHaveLength(3);
  });
});
