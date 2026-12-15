import { describe, expect, it, vi } from "vitest";
import { type TFile } from "obsidian";
import { type AgentMessage } from "@earendil-works/pi-agent-core";
import { STOPPED_APPROVAL_REASON } from "../../../src/agent/tool-call-controller";
import { held, text, tools } from "../../support/fake-gateway";
import { persistedActionAuditEvents, wireUserTexts } from "../../support/agent-service-harness";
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

  // FakeVault.adapter has no append, remove or trashLocal yet (W3); the harness stands in for them.
  const adapterOf = (h: TurnHarness) => h.vault.adapter as unknown as Record<"append" | "remove" | "trashLocal", (...args: string[]) => Promise<void>>;
  // Every call that changes vault files is tracked, so a late one is caught after Stop.
  const lateWrites: [string, (h: TurnHarness) => Promise<unknown>][] = [
    ["create", (h) => h.vault.create("late.md", "x")],
    ["createBinary", (h) => h.vault.createBinary("late.bin", new TextEncoder().encode("x").buffer)],
    ["process", (h) => h.vault.process(h.vault.getAbstractFileByPath("seed.md") as TFile, (text) => text + "x")],
    ["modify", (h) => h.vault.modify(h.vault.getAbstractFileByPath("seed.md") as TFile, "x")],
    ["append", (h) => h.vault.append(h.vault.getAbstractFileByPath("seed.md") as TFile, "x")],
    ["trash", (h) => h.vault.trash(h.vault.getAbstractFileByPath("seed.md") as TFile, true)],
    ["createFolder", (h) => h.vault.createFolder("late-folder")],
    ["adapter.write", (h) => h.vault.adapter.write("late.md", "x")],
    ["adapter.append", (h) => adapterOf(h).append("seed.md", "x")],
    ["adapter.writeBinary", (h) => h.vault.adapter.writeBinary("late.bin", new TextEncoder().encode("x").buffer)],
    ["adapter.rename", (h) => h.vault.adapter.rename("seed.md", "moved.md")],
    ["adapter.remove", (h) => adapterOf(h).remove("seed.md")],
    ["adapter.trashLocal", (h) => adapterOf(h).trashLocal("seed.md")],
    ["adapter.rmdir", (h) => h.vault.adapter.rmdir("dir", true)],
    ["adapter.mkdir", (h) => h.vault.adapter.mkdir("late-dir")],
    ["fileManager.trashFile", (h) => h.app.fileManager.trashFile(h.vault.getAbstractFileByPath("seed.md") as TFile)],
  ];
  it.each(lateWrites)("a vault write after Stop: %s", async (op, act) => {
    const h = await makeTurnHarness({ turns: [text("hi")] });
    await h.vault.create("seed.md", "s");
    await h.vault.createFolder("dir");
    h.writes.length = 0;
    h.stop();
    await act(h);
    expect(h.writes.map((entry) => entry.op)).toContain(op);
    await expect(assertTurnInvariants(h, { noSession: true })).rejects.toThrow(/no vault write after Stop/);
  });

  it("the tracked fakes do what their names say, so a late row is not tracking a no-op", async () => {
    const h = await makeTurnHarness({ turns: [text("hi")] });
    await h.vault.createBinary("bin.md", new TextEncoder().encode("bytes").buffer);
    expect(await read(h, "bin.md")).toBe("bytes");
    await adapterOf(h).append("bin.md", "+more");
    expect(await h.vault.adapter.read("bin.md")).toBe("bytes+more");
    await h.vault.adapter.mkdir(".hidden");
    await h.vault.adapter.write(".hidden/x.md", "orig");
    await adapterOf(h).append(".hidden/x.md", "+app");
    expect(await h.vault.adapter.read(".hidden/x.md")).toBe("orig+app");
    await adapterOf(h).remove(".hidden/x.md");
    expect(await h.vault.adapter.exists(".hidden/x.md")).toBe(false);
    await adapterOf(h).remove("bin.md");
    expect(h.vault.getAbstractFileByPath("bin.md")).toBeNull();
    await expect(adapterOf(h).remove("missing.md")).rejects.toThrow(/ENOENT/);
  });

  it("a write before Stop is recorded with its path and is not a write after Stop", async () => {
    const h = await makeTurnHarness({ turns: [text("hi")] });
    await h.vault.create("seed.md", "s");
    h.writes.length = 0;
    const file = h.vault.getAbstractFileByPath("seed.md") as TFile;
    await h.vault.modify(file, "m");
    await h.vault.process(file, (value) => value + "p");
    await h.vault.append(file, "a");
    await h.app.fileManager.trashFile(file);
    expect(h.writes.map((entry) => [entry.op, entry.path, entry.afterStop, entry.endedAfterStop])).toEqual([
      ["modify", "seed.md", false, false],
      ["process", "seed.md", false, false],
      ["append", "seed.md", false, false],
      ["fileManager.trashFile", "seed.md", false, false],
    ]);
    await assertTurnInvariants(h, { noSession: true });
  });

  it("the tracked stand-ins and createBinary behave: trashLocal removes, a missing file is appended to, a duplicate throws", async () => {
    const h = await makeTurnHarness({ turns: [text("hi")] });
    await h.vault.create("gone.md", "x");
    await adapterOf(h).trashLocal("gone.md");
    expect(await h.vault.adapter.exists("gone.md")).toBe(false);
    await adapterOf(h).append("fresh.md", "new");
    expect(await h.vault.adapter.read("fresh.md")).toBe("new");
    const made = await h.vault.createBinary("b.md", new TextEncoder().encode("1").buffer);
    expect(made.path).toBe("b.md");
    await expect(h.vault.createBinary("b.md", new TextEncoder().encode("2").buffer)).rejects.toThrow(/already exists/);
    expect(await read(h, "b.md")).toBe("1");
  });

  it("a held write does not hold the next one: the hold is used once", async () => {
    const h = await makeTurnHarness({ turns: [text("hi")] });
    const hold = h.holdNextWrite();
    const first = h.vault.create("first.md", "1");
    await hold.reached();
    await h.vault.create("second.md", "2"); // not held, so this ends while the first waits
    expect(await read(h, "second.md")).toBe("2");
    expect(h.vault.getAbstractFileByPath("first.md")).toBeNull();
    hold.release();
    await first;
    expect(await read(h, "first.md")).toBe("1");
  });

  it("a write that fails still ends: endedAfterStop is set", async () => {
    const h = await makeTurnHarness({ turns: [text("hi")] });
    await h.vault.create("dup.md", "a");
    const hold = h.holdNextWrite();
    const failing = h.vault.create("dup.md", "b").catch((error: unknown) => error);
    await hold.reached();
    h.stop();
    hold.release();
    expect(String(await failing)).toMatch(/already exists/);
    expect(h.writes.at(-1)).toMatchObject({ op: "create", path: "dup.md", afterStop: false, endedAfterStop: true });
    await assertTurnInvariants(h, { noSession: true });
  });

  it("a write that starts before Stop and ends after it is visible, and is not a write after Stop", async () => {
    const h = await makeTurnHarness({ turns: [text("hi")] });
    const hold = h.holdNextWrite();
    const pending = h.vault.adapter.write("slow.md", "x");
    await hold.reached();
    expect(h.writes.find((entry) => entry.op === "adapter.write")).toMatchObject({ afterStop: false });
    expect(h.writes.find((entry) => entry.op === "adapter.write")?.endedAfterStop).toBeUndefined();
    h.stop();
    hold.release();
    await pending;
    expect(h.writes.find((entry) => entry.op === "adapter.write")).toMatchObject({ afterStop: false, endedAfterStop: true });
    await assertTurnInvariants(h, { noSession: true });
  });

  it("an outside edit is not blocked by an armed write hold, and is not the agent's write", async () => {
    const h = await makeTurnHarness({ turns: [text("hi")] });
    await h.vault.create("note.md", "v1");
    h.writes.length = 0;
    const hold = h.holdNextWrite();
    await expect(Promise.race([h.editOutside("note.md", "v2").then(() => "done"), new Promise((resolve) => setTimeout(() => resolve("blocked"), 300))])).resolves.toBe("done");
    expect(h.writes).toEqual([]);
    expect(await read(h, "note.md")).toBe("v2");
    // The hold is still armed for the agent's next write.
    const next = h.vault.create("other.md", "x");
    await hold.reached();
    hold.release();
    await next;
  });

  it("an outside edit creates a new file without the hold and without a tracked write", async () => {
    const h = await makeTurnHarness({ turns: [text("hi")] });
    const hold = h.holdNextWrite();
    await expect(Promise.race([h.editOutside("fresh.md", "new").then(() => "done"), new Promise((resolve) => setTimeout(() => resolve("blocked"), 300))])).resolves.toBe("done");
    expect(h.writes).toEqual([]);
    expect(await read(h, "fresh.md")).toBe("new");
    hold.release();
  });

  it("approval.reached() is once per card: a second call for the same card waits", async () => {
    const h = await makeTurnHarness({ turns: [write("note.md", "hi"), text("done")] });
    h.send("write it");
    await h.approval.reached();
    const again = h.approval.reached().then(() => "reached");
    await expect(Promise.race([again, new Promise((resolve) => setTimeout(() => resolve("waiting"), 150))])).resolves.toBe("waiting");
    h.approval.approve();
    await assertTurnInvariants(h);
    again.catch(() => undefined);
  });

  it("approval.reached(): two calls made before the card opens take one card, not two", async () => {
    const h = await makeTurnHarness({ turns: [write("note.md", "hi"), text("done")] });
    const first = h.approval.reached().then(() => "first");
    const second = h.approval.reached().then(() => "second");
    h.send("write it");
    await expect(first).resolves.toBe("first");
    await expect(Promise.race([second, new Promise((resolve) => setTimeout(() => resolve("waiting"), 150))])).resolves.toBe("waiting");
    h.approval.approve();
    await assertTurnInvariants(h);
    second.catch(() => undefined);
  });

  it("approval.reached(): each card needs its own call, the second card too", async () => {
    const h = await makeTurnHarness({ turns: [tools([{ id: "c1", name: "write", args: { path: "a.md", content: "a" } }, { id: "c2", name: "write", args: { path: "b.md", content: "b" } }]), text("done")] });
    h.send("write both");
    await h.approval.reached();
    h.approval.approve();
    await h.approval.reached(); // the second card
    const again = h.approval.reached().then(() => "reached");
    await expect(Promise.race([again, new Promise((resolve) => setTimeout(() => resolve("waiting"), 150))])).resolves.toBe("waiting");
    h.approval.approve();
    await assertTurnInvariants(h);
    again.catch(() => undefined);
  });

  it("approval.reached() works after the card settled", async () => {
    const h = await makeTurnHarness({ turns: [write("note.md", "hi"), text("done")] });
    h.send("write it");
    await vi.waitFor(() => expect(h.approval.pending()).toBe(1));
    h.stop(); // the card settles as stopped before the row asks
    await h.approval.reached();
    await assertTurnInvariants(h);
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

const decisions = (events: Awaited<ReturnType<typeof persistedActionAuditEvents>>) =>
  events.flatMap((event) => ("decision" in event && "toolName" in event ? [[event.decision, event.toolName]] : []));

describe("hold point: approval, calls that need no card or a remembered one", () => {
  const edit = (path: string, content: string, id: string) => ({ id, name: "write", args: { path, content } });

  // A5 (Allow in this chat): the grant is per tool and lasts the chat.
  it("Allow in this chat: the next call of the same tool needs no card", async () => {
    const h = await makeTurnHarness({ turns: [write("a.md", "a", "c1"), write("b.md", "b", "c2"), text("done")] });
    h.send("write two notes");
    await h.approval.reached();
    h.approval.approveAlways();
    await assertTurnInvariants(h);
    expect(h.approval.opened()).toBe(1);
    expect(await read(h, "a.md")).toBe("a");
    expect(await read(h, "b.md")).toBe("b");
  });

  it("Allow in this chat is for one tool: another tool still asks", async () => {
    const h = await makeTurnHarness({
      turns: [write("a.md", "a", "c1"), tools([{ id: "c2", name: "edit", args: { path: "seed.md", edits: [{ oldText: "old", newText: "new" }] } }]), text("done")],
    });
    await h.vault.create("seed.md", "old");
    h.send("write, then edit");
    await h.approval.reached();
    h.approval.approveAlways();
    await h.approval.reached();
    h.approval.approve();
    await assertTurnInvariants(h);
    expect(h.approval.opened()).toBe(2);
    expect(await read(h, "seed.md")).toBe("new");
  });

  it("approve once: the next call of the same tool asks again", async () => {
    const h = await makeTurnHarness({ turns: [write("a.md", "a", "c1"), write("b.md", "b", "c2"), text("done")] });
    h.send("write two notes");
    await h.approval.reached();
    h.approval.approve();
    await h.approval.reached();
    h.approval.approve();
    await assertTurnInvariants(h);
    expect(h.approval.opened()).toBe(2);
  });

  // Chaos A4, A13 (APPR-9): a path the file tools refuse fails before any card.
  it.each(["../escape.md", "/abs/escape.md"])("a write to %s opens no card, writes nothing, and the model gets the path error", async (target) => {
    const h = await makeTurnHarness({ turns: [tools([edit(target, "x", "c1")]), text("done")] });
    h.send("write outside");
    await assertTurnInvariants(h);
    expect(h.approval.opened()).toBe(0);
    expect(h.writes).toEqual([]);
    expect(toolResultText(h)).toContain("This path is not allowed");
  });

  // U4 #11: a private path is blocked before the card, and the denial is recorded.
  it("a write to a private path opens no card, writes nothing, and is recorded as denied", async () => {
    const h = await makeTurnHarness({ turns: [write("Private/secret.md", "x"), text("done")], settings: { ignoredGlobs: "Private/**" } });
    h.send("write secret");
    await assertTurnInvariants(h);
    expect(h.approval.opened()).toBe(0);
    expect(h.writes).toEqual([]);
    expect(h.vault.getAbstractFileByPath("Private/secret.md")).toBeNull();
    const events = await persistedActionAuditEvents(h.adapter, h.service);
    expect(decisions(events)).toContainEqual(["denied", "write"]);
  });

  // TURN-15: a denied or stopped write is in the saved record, and a reload keeps it.
  it("deny: the saved audit records the denial, and a reload still has it", async () => {
    const h = await makeTurnHarness({ turns: [write("note.md", "hi"), text("done")] });
    h.send("write it");
    await h.approval.reached();
    h.approval.deny();
    await assertTurnInvariants(h);
    expect(h.vault.getAbstractFileByPath("note.md")).toBeNull();
    const before = decisions(await persistedActionAuditEvents(h.adapter, h.service));
    expect(before).toContainEqual(["denied", "write"]);
    await h.reload();
    expect(decisions(await persistedActionAuditEvents(h.adapter, h.service))).toEqual(before);
  });

  it("Stop at the card: the saved audit records a denial and nothing is written", async () => {
    const h = await makeTurnHarness({ turns: [write("note.md", "hi"), text("never")] });
    h.send("write it");
    await h.approval.reached();
    h.stop();
    await assertTurnInvariants(h);
    expect(h.vault.getAbstractFileByPath("note.md")).toBeNull();
    const events = await persistedActionAuditEvents(h.adapter, h.service);
    expect(decisions(events)).toContainEqual(["denied", "write"]);
    // The saved record tells Stop from Deny: a reload shows "Stopped by you", not "Denied by you".
    const stoppedReason = events.flatMap((event) => ("reason" in event && typeof event.reason === "string" ? [event.reason] : []));
    expect(stoppedReason).toContain(STOPPED_APPROVAL_REASON);
  });
});

describe("hold point: a subagent runs", () => {
  const subagent = (id = "c1") => tools([{ id, name: "subagent", args: { agent: "explorer", task: "look" } }]);
  // The fake gateway answers requests in order. The child asks first, then the parent continues.
  const childStopped = (h: TurnHarness) => vi.waitFor(() => expect(h.service.hasRunningSubagents()).toBe(false), { timeout: 3000 });

  // U5 #1 and #593 R1: a child that ends while the parent waits at the stream.
  it("the child ends while the parent waits at the stream: the report comes after the parent's reply, in a new turn, in the same order after a reload", async () => {
    const h = await makeTurnHarness({ turns: [subagent(), text("child done"), held(text("parent reply")), text("after the report")] });
    h.send("go");
    await h.streamReached(3);
    await childStopped(h);
    h.gateway.release();
    await assertTurnInvariants(h);
    const shape = h.service.getMessages().map((message) => message.role);
    expect(shape).toEqual(["user", "assistant", "toolResult", "assistant", "user", "assistant"]);
    const report = texts([h.service.getMessages()[4]]);
    expect(report).toContain("subagent_report");
    expect(texts([h.service.getMessages()[5]])).toContain("after the report");
    expect(h.gateway.requests.filter((request) => request.path.endsWith("/chat/completions"))).toHaveLength(4);
  });

  // U5 #1: Stop on the parent is not a Stop on the child, and the report of a child that ran on does not start a turn after Stop.
  it("Stop on the parent while the child runs: the child runs on, and its report starts no new turn", async () => {
    const h = await makeTurnHarness({ turns: [subagent(), held(text("child report")), text("must not run")] });
    h.send("go");
    await h.streamReached(2);
    expect(h.service.hasRunningSubagents()).toBe(true);
    h.stop();
    expect(h.service.hasRunningSubagents()).toBe(true);
    h.gateway.release();
    await childStopped(h);
    expect(h.gateway.requests.filter((request) => request.path.endsWith("/chat/completions"))).toHaveLength(2);
    expect(texts(h.service.getMessages())).not.toContain("must not run");
    await h.settle();
  });

  // F4-2: a child's spend is saved only with its report. A report that never lands (Stop, spend cap) takes the spend with it.
  it.fails("F4-2: the spend of a child that ran on after Stop is still counted after a reload", async () => {
    const usage = { prompt_tokens: 1000, completion_tokens: 500 };
    const h = await makeTurnHarness({ turns: [subagent(), held(text("child report", { usage })), text("must not run")] });
    h.send("go");
    await h.streamReached(2);
    h.stop();
    h.gateway.release();
    await childStopped(h);
    await h.settle();
    const spent = h.service.getSessionUsage().cost.total;
    await h.reload();
    expect(h.service.getSessionUsage().cost.total).toBeCloseTo(spent, 10);
  });

  // U4 #9: the spend cap stops a running child; what it cost stays counted after a reload.
  it.fails("F4-2: the spend cap ends the child, and the cost it billed stays counted after a reload", async () => {
    const usage = { prompt_tokens: 1000, completion_tokens: 500 };
    const h = await makeTurnHarness({
      turns: [subagent(), held(text("child answer", { usage })), text("parent reply")],
      settings: { notifications: { enabled: true, costAlertUsd: 0, costCapUsd: 0.01, totalCapUsd: 0 } as never },
    });
    h.send("go");
    await h.streamReached(2);
    h.gateway.release();
    await childStopped(h);
    await h.settle();
    await vi.waitFor(() => expect(h.service.getSessionUsage().cost.total).toBeGreaterThan(0));
    const spent = h.service.getSessionUsage().cost.total;
    expect(spent).toBeGreaterThan(0);
    await h.reload();
    expect(h.service.getSessionUsage().cost.total).toBeCloseTo(spent, 10);
  });
});
