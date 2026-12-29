import { browser } from "@wdio/globals";
import { FakeGateway, listenGateway, type GatewayTurn } from "../../support/fake-gateway";
import { openChat } from "./chat";
import { waitForComposerReady } from "./layout";

/**
 * The wire seam for specs: a `FakeGateway` on 127.0.0.1 behind the production request path, with the
 * plugin pointed at it. Call `useGateway` in `before` or in a test, and `closeGateway` in `after` or
 * `afterEach`. The price is the one the unit helpers use (`GATEWAY_PRICE`). The plugin reads the price the
 * gateway lists when a chat starts, in the background: a test that checks a cost sets `awaitPrice`.
 */

const PRICED = [{ id: "fake-model", context_length: 128_000, pricing: { prompt: "0.00001", completion: "0.00002" } }];
let close: (() => Promise<void>) | undefined;

export interface UseGatewayOptions {
  /** The base path of the OpenAI-compatible URL. */
  basePath?: string;
  /** The OpenAI-compatible API format (`chat-completions` default, or `responses` #587). */
  apiFormat?: "chat-completions" | "responses";
  /** List no priced models: the model's price stays unknown (the `$?` composer case, #625). */
  unpriced?: boolean;
  /** The agent mode: Safe asks before a change, YOLO runs it without a card. Default Safe. */
  mode?: "safe" | "yolo";
  /** Wait until the price is stored: for a test that checks a cost. Keep `newConversation` on. */
  awaitPrice?: boolean;
  /** Start a new chat after the setup. Default true. */
  newConversation?: boolean;
}

async function startNewConversation(): Promise<void> {
  await browser.executeObsidian(async ({ app }) => {
    const view = app.workspace.getLeavesOfType("agentic-chat-chat-view")[0]?.view as unknown as { startNewConversation: () => Promise<void> };
    await view.startNewConversation();
  });
  await waitForComposerReady();
}

export async function useGateway(turns: GatewayTurn[], options: UseGatewayOptions = {}): Promise<FakeGateway> {
  await closeGateway();
  const gateway = new FakeGateway(turns, { models: options.unpriced ? [] : PRICED });
  const served = await listenGateway(gateway);
  close = served.close;
  await browser.executeObsidian(
    async ({ app }, args) => {
      const plugin = (app as unknown as {
        plugins: { plugins: Record<string, { settings: Record<string, unknown> & { approval: Record<string, unknown> }; saveSettings: () => Promise<void>; setMode: (mode: string) => boolean }> };
      }).plugins.plugins["agentic-chat"];
      plugin.settings.provider = "openai-compatible";
      plugin.settings.openaiCompatibleBaseUrl = args.baseUrl;
      plugin.settings.openaiCompatibleApiFormat = args.apiFormat;
      plugin.settings.openaiCompatibleModel = "fake-model";
      plugin.settings.openaiCompatibleApiKey = "wire-key";
      plugin.settings.approval = { ...plugin.settings.approval, perTool: {} };
      await plugin.saveSettings();
      plugin.setMode(args.mode);
    },
    { baseUrl: `${served.origin}${options.basePath ?? "/v1"}`, apiFormat: options.apiFormat ?? "chat-completions", mode: options.mode ?? "safe" },
  );
  // Scripted turns from another spec would replace the wire: drop them, then start a new chat.
  await browser.execute(() => {
    delete (window as { __AGENTIC_CHAT_E2E_TURNS__?: unknown }).__AGENTIC_CHAT_E2E_TURNS__;
  });
  await openChat();
  // Awaited, not the command: it returns at once, and a new chat landing later drops what the test attached.
  if (options.newConversation !== false) await startNewConversation();
  if (options.awaitPrice) await waitForGatewayPrice(served.origin);
  return gateway;
}

/**
 * The price probe runs in the background, so a prompt sent at once can be billed
 * as unpriced. Wait until this gateway's answer is stored (#587).
 */
async function waitForGatewayPrice(origin: string): Promise<void> {
  await browser.waitUntil(
    () =>
      browser.executeObsidian(async ({ app }, gatewayOrigin) => {
        const plugin = (app as unknown as { plugins: { plugins: Record<string, { manifest: { dir: string } }> } }).plugins.plugins["agentic-chat"];
        const path = `${plugin.manifest.dir}/capabilities-cache.json`;
        return (await app.vault.adapter.exists(path)) && (await app.vault.adapter.read(path)).includes(gatewayOrigin);
      }, origin),
    { timeout: 10_000, timeoutMsg: "the gateway's price was never stored" },
  );
}

export async function closeGateway(): Promise<void> {
  await close?.();
  close = undefined;
}
