import { $, browser, expect } from "@wdio/globals";
import { afterEach, before, describe, it } from "mocha";
import { allowApproval, noteExists, openChat, readNote, sendPrompt, transcriptText, trashPaths, waitForApproval, waitForIdle, waitForTranscript } from "../support/chat";
import { FakeGateway, listenGateway, text, tool, type GatewayTurn } from "../../support/fake-gateway";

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

const PRICED = [{ id: "fake-model", pricing: { prompt: "0.00001", completion: "0.00002" } }];
let close: (() => Promise<void>) | undefined;

async function useGateway(turns: GatewayTurn[], basePath = "/v1"): Promise<FakeGateway> {
  const gateway = new FakeGateway(turns, { models: PRICED });
  const served = await listenGateway(gateway);
  close = served.close;
  await browser.executeObsidian(async ({ app }, baseUrl) => {
    const plugin = (app as unknown as {
      plugins: { plugins: Record<string, { settings: Record<string, unknown> & { approval: Record<string, unknown> }; saveSettings: () => Promise<void> }> };
    }).plugins.plugins["agentic-chat"];
    plugin.settings.provider = "openai-compatible";
    plugin.settings.openaiCompatibleBaseUrl = baseUrl;
    plugin.settings.openaiCompatibleModel = "fake-model";
    plugin.settings.openaiCompatibleApiKey = "wire-key";
    plugin.settings.approval = { ...plugin.settings.approval, mutating: "ask", perTool: {} };
    await plugin.saveSettings();
  }, `${served.origin}${basePath}`);
  // Scripted turns from another spec would replace the wire: drop them, then start a new chat.
  await browser.execute(() => {
    delete (window as { __AGENTIC_CHAT_E2E_TURNS__?: unknown }).__AGENTIC_CHAT_E2E_TURNS__;
  });
  await browser.executeObsidianCommand("agentic-chat:new-conversation");
  await openChat();
  return gateway;
}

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
    await close?.();
    close = undefined;
  });

  it("answers over the wire and shows the tokens and the cost the gateway prices (release bundle)", async function () {
    const gateway = await useGateway([text("Hello from the wire.", { usage: { prompt_tokens: 100_000, completion_tokens: 50_000 } })]);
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
    const gateway = await useGateway([text("Root endpoint works.")], "/chat/completions");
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
});
