import { $, browser, expect } from "@wdio/globals";
import { afterEach, before, describe, it } from "mocha";
import { allowApproval, noteExists, readNote, sendPrompt, transcriptText, trashPaths, waitForApproval, waitForIdle, waitForTranscript } from "../support/chat";
import { text, tool } from "../../support/fake-gateway";
import { closeGateway, useGateway } from "../support/wire";
import { expectUserSees } from "../support/visible";

/**
 * The wire tier (plan B2): no scripted stream. The plugin talks to a fake
 * OpenAI-compatible gateway on 127.0.0.1 over the production request path
 * (`requestUrl`, request shaping, retries, the JSON-to-stream converter, usage,
 * cost). Each scenario checks what the user sees and what reached the wire;
 * the write scenario also checks the vault and the session file.
 *
 * A title tagged "(release bundle)" also runs on the production bundle, which
 * has no scripted-turn hook at all (`check` and `verify -- app --prod`, step
 * "production wire").
 */

async function lastTurnMeta(): Promise<string> {
  return await browser.execute(() => {
    const metas = Array.from(document.querySelectorAll<HTMLElement>('[data-ac="turn-meta"]'));
    return metas.at(-1)?.innerText ?? "";
  });
}

async function sessionJsonl(): Promise<string> {
  return await browser.executeObsidian(async ({ app }) => {
    const plugin = (app as unknown as { plugins: { plugins: Record<string, { manifest: { dir: string } }> } }).plugins.plugins["agentic-chat"];
    const dir = `${plugin.manifest.dir}/sessions`;
    const listed = await app.vault.adapter.list(dir);
    const newest = [...listed.files].sort().at(-1);
    return newest ? await app.vault.adapter.read(newest) : "";
  });
}

describe("wire tier: a fake gateway at the wire", function () {
  before(async function () {
    await trashPaths(["Wire/Note.md"]);
  });

  afterEach(async function () {
    await closeGateway();
  });

  it("answers over the wire and shows the tokens and the cost the gateway prices (release bundle)", async function () {
    const gateway = await useGateway([text("Hello from the wire.", { usage: { prompt_tokens: 100_000, completion_tokens: 50_000 } })], { awaitPrice: true });
    await sendPrompt("say hello");
    await waitForTranscript("Hello from the wire.", 30_000);
    await waitForIdle();
    // The meta row shows on hover, so check its text, not its visibility.
    // 100k x $0.00001 + 50k x $0.00002 = $2.00
    expect(await lastTurnMeta()).toMatch(/150k tokens.*\$2\.00/);
    const [request] = gateway.chatRequests;
    expect(request?.path).toBe("/v1/chat/completions");
    expect(request?.headers.authorization).toBe("Bearer wire-key");
    expect(request?.body?.stream).toBe(false);
  });

  it("keeps a 1.1 base URL that is the bare /chat/completions endpoint working (L1)", async function () {
    const gateway = await useGateway([text("Root endpoint works.")], { basePath: "/chat/completions" });
    await sendPrompt("hello");
    await waitForTranscript("Root endpoint works.", 30_000);
    expect(gateway.chatRequests.map((request) => request.path)).toEqual(["/chat/completions"]);
    expect(await transcriptText()).not.toMatch(/404/);
  });

  it("shows the text of a JSON answer whose content is an array of parts (L5)", async function () {
    await useGateway([text("Parts become text.", { quirks: { jsonOnly: true, contentArray: true, noFinishReason: true } })]);
    await sendPrompt("hello");
    await waitForTranscript("Parts become text.", 30_000);
    expect(await transcriptText()).not.toMatch(/object Object|finish_reason/);
  });

  it("writes a note after Allow: the card, the vault, the session file, and the follow-up request agree", async function () {
    const gateway = await useGateway([tool("write", { path: "Wire/Note.md", content: "written over the wire" }, { id: "call_w1" }), text("I wrote the note.")]);
    await sendPrompt("write the note");
    await waitForApproval(30_000);
    expect(await noteExists("Wire/Note.md")).toBe(false);
    await allowApproval();
    await waitForTranscript("I wrote the note.", 30_000);
    await waitForIdle();
    expect(await readNote("Wire/Note.md")).toBe("written over the wire");
    const followUp = gateway.chatRequests[1]?.body?.messages as Array<{ role: string; tool_call_id?: string }> | undefined;
    expect(followUp?.some((message) => message.role === "tool" && message.tool_call_id === "call_w1")).toBe(true);
    const session = await sessionJsonl();
    expect(session).toContain('"toolCallId":"call_w1"');
    expect(session).toContain("I wrote the note.");
    await expect($('[data-ac="messages"]')).toHaveText(expect.stringContaining("I wrote the note."));
  });

  it("runs a tool call over the Responses API and shows the tokens (release bundle)", async function () {
    const gateway = await useGateway(
      [tool("write", { path: "Wire/ResponsesNote.md", content: "written over Responses" }, { id: "call_w1" }), text("I wrote the note over Responses.")],
      { apiFormat: "responses", awaitPrice: true },
    );
    await sendPrompt("write the note");
    await waitForApproval(30_000);
    expect(await noteExists("Wire/ResponsesNote.md")).toBe(false);
    await allowApproval();
    await waitForTranscript("I wrote the note over Responses.", 30_000);
    await waitForIdle();
    expect(await readNote("Wire/ResponsesNote.md")).toBe("written over Responses");
    expect(gateway.chatRequests.map((request) => request.path)).toEqual(["/v1/responses", "/v1/responses"]);
    expect(gateway.chatRequests[0]?.body?.stream).toBe(false);
    const input = gateway.chatRequests[1]?.body?.input as Array<{ type: string; call_id?: string }> | undefined;
    expect(input?.some((item) => item.type === "function_call_output" && item.call_id === "call_w1")).toBe(true);
    // Each fake turn reports 100 + 20 tokens; the meta row shows the session totals and their priced cost.
    // 200 input x $0.00001 + 40 output x $0.00002 = $0.0028.
    expect(await lastTurnMeta()).toMatch(/240 tokens · \$0\.0028/);
    const session = await sessionJsonl();
    expect(session).toContain('"api":"openai-responses"');
  });

  it("shows $? rather than $0.00 in the composer when the Responses model has no price (#625)", async function () {
    await useGateway([text("Hello from an unpriced gateway.")], { apiFormat: "responses", unpriced: true });
    await sendPrompt("say hello");
    await waitForTranscript("Hello from an unpriced gateway.", 30_000);
    await waitForIdle();
    await expectUserSees('[data-ac="session-cost"]');
    const cost = await browser.execute(() => {
      const el = document.querySelector<HTMLElement>('[data-ac="session-cost"]');
      return { text: el?.textContent ?? "", title: el?.getAttribute("title") ?? "" };
    });
    expect(cost.text).toBe("$?");
    expect(cost.title).toMatch(/Price unknown/);
  });

  it("offers no Off in the thinking knob for a Responses gateway model (#625 review)", async function () {
    await useGateway([text("hi")], { apiFormat: "responses", unpriced: true });
    await sendPrompt("hello");
    await waitForTranscript("hi", 30_000);
    await waitForIdle();
    await expectUserSees('[data-ac="effort"]');
    const readEffort = async (): Promise<string> =>
      (await browser.execute(() => document.querySelector<HTMLElement>('[data-ac="effort"]')?.innerText.trim().toLowerCase() ?? ""));
    const seen = new Set<string>([await readEffort()]);
    for (let click = 0; click < 5; click += 1) {
      const before = await readEffort();
      await $('[data-ac="effort"]').click();
      await browser.waitUntil(async () => (await readEffort()) !== before, { timeout: 5_000, timeoutMsg: "the effort knob did not cycle" });
      seen.add(await readEffort());
    }
    expect(seen.has("off")).toBe(false);
    expect(seen.has("low") && seen.has("medium") && seen.has("high")).toBe(true);
  });
});
