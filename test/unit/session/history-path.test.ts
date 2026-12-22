import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { buildSummaryMessage } from "../../../src/agent/compaction";
import { historyEntries, rewoundHistory, type PathEntry } from "../../../src/session/history-path";

const message = (id: string, at: number, content = id): PathEntry =>
  ({ type: "message", id, parentId: null, timestamp: "t", message: { role: "user", content, timestamp: at } as AgentMessage }) as PathEntry;
const compaction = (id: string, firstKeptEntryId: string, summary = id): PathEntry =>
  ({ type: "compaction", id, parentId: null, timestamp: "t", summary: buildSummaryMessage(summary, 1), firstKeptEntryId }) as PathEntry;
const end = (id: string, status: "compacted" | "skipped"): PathEntry =>
  ({ type: "action_audit", id, parentId: null, timestamp: "t", event: { category: "compaction", action: "end", status } }) as unknown as PathEntry;
const ids = (entries: readonly PathEntry[]): string[] => entries.map((entry) => entry.id);

describe("history path across two compactions", () => {
  it("keeps every turn when a rewind put two compaction records next to each other", () => {
    // c1 has no audit record; the rewind moved c2 up behind it.
    const path = [message("m0", 0), message("m1", 1), message("m2", 2), message("m3", 3), compaction("c1", "m2"), compaction("c2", "m3")];
    expect(ids(historyEntries(path))).toEqual(["m0", "m1", "m2", "m3", "c1", "c2"]);
  });

  it("keeps every turn when two real compactions have the same summary text", () => {
    // c2 moved up behind c1 by a rewind; it points before c1, so it is no old copy.
    const path = [message("m0", 0), message("m1", 1), message("m2", 2), compaction("c1", "m1", "same"), compaction("c2", "m2", "same")];
    expect(ids(historyEntries(path))).toEqual(["m0", "m1", "m2", "c1", "c2"]);
  });

  it("keeps the turns that an old second compaction summarized and did not copy", () => {
    // 1.4.x: c2 sits right after c1 and copies only the newest turn (m3 -> m3b).
    const path = [message("m0", 0), message("m1", 1), message("m2", 2), message("m3", 3), compaction("c1", "m2"), compaction("c2", "m3b"), message("m3b", 3, "m3")];
    expect(ids(historyEntries(path))).toEqual(["m0", "m1", "m2", "c1", "c2", "m3b"]);
  });

  it("still hides the originals that an old rewind copied or removed", () => {
    // 1.4.x rewind before m3: same summary again, only m2 copied.
    const path = [message("m0", 0), message("m1", 1), message("m2", 2), message("m3", 3), compaction("c1", "m2", "same"), compaction("c2", "m2b", "same"), message("m2b", 2, "m2")];
    expect(ids(historyEntries(path))).toEqual(["m0", "m1", "c2", "m2b"]);
  });

  it("gives a kept compaction only its own result line", () => {
    // c1 lost its audit record; the audits of the later, cut pass must not move to it.
    const path = [
      message("m0", 0), message("m1", 1), message("m2", 2), compaction("c1", "m1"), message("m3", 3), message("m4", 4),
      compaction("c2", "m4"), end("e2", "compacted"), end("s3", "skipped"),
    ];
    // The cut is before c1's record, and c1 covers only m0: c1 stays, c2 and both later audits go.
    expect(ids(rewoundHistory(path, 2))).toEqual(["m0", "m1", "c1"]);
  });
});
