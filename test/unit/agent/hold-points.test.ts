import { describe, expect, it } from "vitest";
import { type TFile } from "obsidian";
import { type AgentMessage } from "@earendil-works/pi-agent-core";
import { held, text, tools } from "../../support/fake-gateway";
import { wireUserTexts } from "../../support/agent-service-harness";
import { assertTurnInvariants, expectPairedToolCalls, makeTurnHarness, type TurnHarness } from "../../support/hold-points";

/**
 * Hold point x action. Each row holds a turn at one point, acts, checks what
 * the action must do, and then checks the shared invariants
 * (test/support/hold-points.ts). A row that shows a known bug is `it.fails`
 * with the finding id from NEXT.md, and asserts the user-visible effect.
 */
const write = (path: string, content: string, id = "call-1") => tools([{ id, name: "write", args: { path, content } }]);
const read = async (h: TurnHarness, path: string) => await h.vault.cachedRead(h.vault.getAbstractFileByPath(path) as TFile);
const texts = (messages: readonly AgentMessage[]) => JSON.stringify(messages.map((message) => (message as { content?: unknown }).content));
const toolResultText = (h: TurnHarness) => texts(h.service.getMessages().filter((message) => message.role === "toolResult"));

describe("the invariants catch what they claim", () => {
  it("a tool call with no result", () => {
    const messages = [{ role: "assistant", content: [{ type: "toolCall", id: "c1", name: "write", arguments: {} }] }] as unknown as AgentMessage[];
    expect(() => expectPairedToolCalls(messages, "live")).toThrow(/one result per tool call/);
  });

  it("a vault write after Stop", async () => {
    const h = await makeTurnHarness({ turns: [text("hi")] });
    h.stop();
    await h.vault.create("late.md", "x");
    await expect(assertTurnInvariants(h, { noSession: true })).rejects.toThrow(/no vault write after Stop/);
  });

  it("a turn that threw", async () => {
    const h = await makeTurnHarness({ turns: [text("hi")] });
    h.errors.push(new Error("boom"));
    await expect(assertTurnInvariants(h, { noSession: true })).rejects.toThrow(/no turn threw/);
  });

  it("a corrupt line in the saved session", async () => {
    const h = await makeTurnHarness({ turns: [text("hi")] });
    h.send("hello");
    await h.settle();
    const path = h.service.getSessionInfo()?.path as string;
    await h.adapter.append(path, "{not json\n");
    await expect(assertTurnInvariants(h)).rejects.toThrow(/every saved line is JSON/);
  });
});

describe("hold point: stream", () => {
  it("Stop while the reply streams: the reply is not shown and no new request starts", async () => {
    const h = await makeTurnHarness({ turns: [held(text("never shown"))] });
    h.send("hello");
    await h.streamReached();
    h.stop();
    h.gateway.release();
    await assertTurnInvariants(h);
    expect(texts(h.service.getMessages())).not.toContain("never shown");
    expect(h.gateway.requests.filter((request) => request.path.endsWith("/chat/completions"))).toHaveLength(1);
  });

  it("reload while the reply streams: the reloaded tab shows the user's message", async () => {
    const h = await makeTurnHarness({ turns: [held(text("never shown"))] });
    h.send("hello");
    await h.streamReached();
    await h.reload();
    h.gateway.release();
    await assertTurnInvariants(h);
    expect(texts(h.service.getMessages())).toContain("hello");
  });

  it("a steered second message while the reply streams reaches the model", async () => {
    const h = await makeTurnHarness({ turns: [held(text("first")), text("second")] });
    h.send("one");
    await h.streamReached();
    h.steer("two");
    h.gateway.release();
    await assertTurnInvariants(h);
    const sent = h.gateway.requests.filter((request) => request.path.endsWith("/chat/completions")).flatMap((request) => wireUserTexts(request.body));
    expect(sent).toContain("two");
  });

  it("the gateway fails: the user sees the error and the turn ends", async () => {
    const h = await makeTurnHarness({ turns: [{ kind: "error", status: 400, body: "bad request" }] });
    h.send("hello");
    await assertTurnInvariants(h);
    expect(h.service.getError()).toMatch(/400|bad request/i);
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
    expect(await read(h, "note.md")).toBe("hi");
    expect(h.writes.filter((entry) => entry.path === "note.md")).toHaveLength(1);
  });

  it("deny: no write, and the model gets the denial", async () => {
    const h = await makeTurnHarness({ turns: [write("note.md", "hi"), text("ok")] });
    h.send("write it");
    await h.approval.reached();
    h.approval.deny();
    await assertTurnInvariants(h);
    expect(h.vault.getAbstractFileByPath("note.md")).toBeNull();
    expect(toolResultText(h)).toMatch(/declined/i);
  });

  it("Stop while the approval card waits: no write, the call ends as stopped", async () => {
    const h = await makeTurnHarness({ turns: [write("note.md", "hi"), text("never")] });
    h.send("write it");
    await h.approval.reached();
    h.stop();
    await assertTurnInvariants(h);
    expect(h.vault.getAbstractFileByPath("note.md")).toBeNull();
    expect(texts(h.service.getMessages())).not.toContain("never");
    // The call ends as stopped or aborted, never as a plain "declined" (that would blame the user).
    expect(toolResultText(h)).toMatch(/stopped before approval|Operation aborted/);
    expect(toolResultText(h)).not.toMatch(/declined/i);
  });

  it("reload while the approval card waits: no write, the reloaded tab keeps the conversation", async () => {
    const h = await makeTurnHarness({ turns: [write("note.md", "hi"), text("never")] });
    h.send("write it");
    await h.approval.reached();
    await h.reload();
    await assertTurnInvariants(h);
    expect(h.vault.getAbstractFileByPath("note.md")).toBeNull();
    expect(texts(h.service.getMessages())).toContain("write it");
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
});
