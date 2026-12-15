import { describe, expect, it } from "vitest";
import { type TFile } from "obsidian";
import { held, text, tools } from "../../support/fake-gateway";
import { assertTurnInvariants, expectPairedToolCalls, makeTurnHarness } from "../../support/hold-points";
import { type AgentMessage } from "@earendil-works/pi-agent-core";

/**
 * Hold point x action. Each row holds a turn at one point, acts, and then checks
 * the shared invariants (test/support/hold-points.ts). A row that shows a known
 * bug is `it.fails` with the finding id from NEXT.md.
 */
const write = (path: string, content: string, id = "call-1") => tools([{ id, name: "write", args: { path, content } }]);
const read = async (h: Awaited<ReturnType<typeof makeTurnHarness>>, path: string) => await h.vault.cachedRead(h.vault.getAbstractFileByPath(path) as TFile);

describe("the invariants catch what they claim", () => {
  it("a tool call with no result", () => {
    const messages = [
      { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "write", arguments: {} }] },
    ] as unknown as AgentMessage[];
    expect(() => expectPairedToolCalls(messages, "live")).toThrow(/one result per tool call/);
  });

  it("a vault write after Stop", async () => {
    const h = await makeTurnHarness({ turns: [text("hi")] });
    h.stop();
    await h.vault.create("late.md", "x");
    await expect(assertTurnInvariants(h)).rejects.toThrow(/no vault write after Stop/);
  });
});

describe("hold point: stream", () => {
  it("Stop while the reply streams", async () => {
    const h = await makeTurnHarness({ turns: [held(text("never shown"))] });
    h.send("hello");
    await h.gateway.waitForRequests(1);
    h.stop();
    h.gateway.release();
    await assertTurnInvariants(h);
  });

  it("reload while the reply streams", async () => {
    const h = await makeTurnHarness({ turns: [held(text("never shown")), text("after reload")] });
    h.send("hello");
    await h.gateway.waitForRequests(1);
    await h.reload();
    h.gateway.release();
    await assertTurnInvariants(h);
  });

  it("a second message while the reply streams", async () => {
    const h = await makeTurnHarness({ turns: [held(text("first")), text("second")] });
    h.send("one");
    await h.gateway.waitForRequests(1);
    h.send("two");
    h.gateway.release();
    await assertTurnInvariants(h);
  });

  it("a second tab opens the session while the reply streams", async () => {
    const h = await makeTurnHarness({ turns: [held(text("first"))] });
    h.send("one");
    await h.gateway.waitForRequests(1);
    await h.secondTab();
    h.gateway.release();
    await assertTurnInvariants(h);
  });

  it("the gateway fails mid-turn", async () => {
    const h = await makeTurnHarness({ turns: [{ kind: "error", status: 500, body: "boom" }], settings: { maxRetries: 0 } as never });
    h.send("hello");
    await assertTurnInvariants(h);
  });
});

describe("hold point: write", () => {
  it("Stop while the first of two writes runs: the second write does not start", async () => {
    const h = await makeTurnHarness({
      turns: [tools([{ id: "w1", name: "write", args: { path: "a.md", content: "a" } }, { id: "w2", name: "write", args: { path: "b.md", content: "b" } }]), text("never")],
      mode: "yolo",
    });
    const hold = h.holdNextWrite();
    h.send("write two notes");
    await hold.reached();
    h.stop();
    hold.release();
    await assertTurnInvariants(h);
    expect(h.vault.getAbstractFileByPath("b.md")).toBeNull();
  });
});

describe("hold point: approval", () => {
  it("approve: the write runs once and the turn ends", async () => {
    const h = await makeTurnHarness({ turns: [write("note.md", "hi"), text("done")] });
    h.send("write it");
    await h.approval.reached();
    h.approval.approve();
    await assertTurnInvariants(h);
  });

  it("deny: no write, and the model gets the denial", async () => {
    const h = await makeTurnHarness({ turns: [write("note.md", "hi"), text("ok")] });
    h.send("write it");
    await h.approval.reached();
    h.approval.deny();
    await assertTurnInvariants(h);
  });

  it("Stop while the approval card waits", async () => {
    const h = await makeTurnHarness({ turns: [write("note.md", "hi"), text("never")] });
    h.send("write it");
    await h.approval.reached();
    h.stop();
    await assertTurnInvariants(h);
  });

  // Owner decision D2 (2026-12-15): refuse the write; the model is told the file changed and reads it again.
  it.fails("A08-M3: an outside edit while the write card waits is not overwritten", async () => {
    const h = await makeTurnHarness({ turns: [write("note.md", "agent text"), text("done")] });
    await h.vault.create("note.md", "v1");
    h.writes.length = 0;
    h.send("rewrite note.md");
    await h.approval.reached();
    await h.editOutside("note.md", "the user's edit");
    h.approval.approve();
    await assertTurnInvariants(h);
    expect(await read(h, "note.md")).toBe("the user's edit");
  });

  it("reload while the approval card waits", async () => {
    const h = await makeTurnHarness({ turns: [write("note.md", "hi"), text("never")] });
    h.send("write it");
    await h.approval.reached();
    await h.reload();
    await assertTurnInvariants(h);
  });
});
