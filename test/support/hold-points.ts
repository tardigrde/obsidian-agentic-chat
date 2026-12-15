import { expect } from "vitest";
import { type AgentMessage } from "@earendil-works/pi-agent-core";
import { type AgentService } from "../../src/agent/agent-service";
import { STOPPED_APPROVAL_REASON, type UserApprovalChoice } from "../../src/agent/tool-call-controller";
import { parseSessionEntries } from "../../src/session/jsonl";
import { type FakeVault } from "../helpers/fake-vault";
import { makeGatewayService, vaultBackedApp, type GatewayServiceOptions } from "./agent-service-harness";
import { type FakeAdapter } from "./fake-adapter";
import { type FakeGateway } from "./fake-gateway";

/**
 * Hold points: stop a turn at a known place, act (Stop, reload, a second tab,
 * an outside edit, another message), then check the same invariants after
 * every scenario. Spec: logs/factory-v4/specs/D-test-foundations.md (D2).
 *
 * Hold points today:
 * - "stream": a held gateway turn (`held(text(...))`); `gateway.waitForRequests(n)` reaches it, `gateway.release()` ends it.
 * - "approval": the approval card is open; `h.approval.reached()`, then `approve()`, `deny()` or an action.
 */

interface PendingApproval {
  resolve: (choice: UserApprovalChoice) => void;
  settled: boolean;
}

/** One change to the vault, for the "no write after Stop" invariant. */
export interface VaultWrite {
  op: string;
  path: string;
  afterStop: boolean;
}

export interface TurnHarness {
  gateway: FakeGateway;
  adapter: FakeAdapter;
  vault: FakeVault;
  /** Every live tab; the first is the tab the scenario started in. */
  tabs: AgentService[];
  /** The current tab: the one that sent last, or the last one opened. */
  readonly service: AgentService;
  writes: VaultWrite[];
  approval: {
    /** Resolves when an approval card is open and waits. */
    reached(): Promise<void>;
    approve(): void;
    deny(): void;
    pending(): number;
  };
  /** Hold the next vault write ("write" hold point): `reached()` when it starts, `release()` lets it finish. */
  holdNextWrite(): { reached(): Promise<void>; release(): void };
  /** Start a turn and do not wait for it; `settle()` waits. */
  send(text: string, tab?: AgentService): void;
  /** The user presses Stop. Vault writes after this count as "after Stop". */
  stop(tab?: AgentService): void;
  /** Obsidian reloads: every tab is disposed, a new tab opens the same session on the same files. */
  reload(): Promise<AgentService>;
  /** A second tab opens the same session while the first one lives. */
  secondTab(): Promise<AgentService>;
  /** Another app changes a vault file. */
  editOutside(path: string, content: string): Promise<void>;
  /** Wait until every started turn has ended. Errors are kept in `errors`. */
  settle(): Promise<void>;
  errors: unknown[];
}

export async function makeTurnHarness(options: GatewayServiceOptions): Promise<TurnHarness> {
  const { app, vault } = vaultBackedApp();
  const queue: PendingApproval[] = [];
  const waiters: Array<() => void> = [];
  // Like the approval card (src/ui/approval-card.ts): an aborted turn settles the card as stopped.
  const confirmToolCall = (_request: unknown, signal?: AbortSignal): Promise<UserApprovalChoice> =>
    new Promise((resolve) => {
      const entry: PendingApproval = { resolve, settled: false };
      const stop = () => {
        if (entry.settled) return;
        entry.settled = true;
        resolve({ approved: false, remember: false, reason: STOPPED_APPROVAL_REASON, stopped: true });
      };
      queue.push(entry);
      if (signal?.aborted) stop();
      else signal?.addEventListener("abort", stop, { once: true });
      while (waiters.length > 0) waiters.shift()?.();
    });
  const first = await makeGatewayService({ ...options, app, confirmToolCall: options.confirmToolCall ?? confirmToolCall });
  const { gateway, adapter, settings } = first;
  const tabs: AgentService[] = [first.service];
  const turns: Array<Promise<void>> = [];
  const errors: unknown[] = [];
  const writes: VaultWrite[] = [];
  let stopped = false;
  let sender: AgentService | undefined;

  let writeHold: { gate: Promise<void>; started: () => void } | undefined;
  for (const op of ["create", "modify", "process", "append", "trash", "createFolder"] as const) {
    const original = (vault[op] as (...args: unknown[]) => Promise<unknown>).bind(vault);
    (vault as unknown as Record<string, unknown>)[op] = async (...args: unknown[]) => {
      const target = args[0] as { path?: string } | string;
      writes.push({ op, path: typeof target === "string" ? target : String(target?.path), afterStop: stopped });
      const hold = writeHold;
      if (hold) {
        writeHold = undefined;
        hold.started();
        await hold.gate;
      }
      return await original(...args);
    };
  }

  const nextApproval = (): PendingApproval => {
    const open = queue.find((entry) => !entry.settled);
    if (!open) throw new Error("hold point: no approval card is open");
    open.settled = true;
    return open;
  };
  const openTab = async (): Promise<AgentService> => {
    const path = tabs.at(-1)?.getSessionInfo()?.path;
    const next = await makeGatewayService({ ...options, turns: [], sharedGateway: gateway, adapter, settings, app, confirmToolCall: options.confirmToolCall ?? confirmToolCall });
    if (path) await next.service.loadSession(path);
    return next.service;
  };

  const harness: TurnHarness = {
    gateway,
    adapter,
    vault,
    tabs,
    get service() {
      return sender && tabs.includes(sender) ? sender : tabs[tabs.length - 1];
    },
    writes,
    errors,
    approval: {
      reached: () =>
        queue.some((entry) => !entry.settled)
          ? Promise.resolve()
          : new Promise<void>((resolve) => waiters.push(resolve)),
      approve: () => nextApproval().resolve({ approved: true, remember: false }),
      deny: () => nextApproval().resolve({ approved: false, remember: false }),
      pending: () => queue.filter((entry) => !entry.settled).length,
    },
    holdNextWrite() {
      let release = () => {};
      let started = () => {};
      const reached = new Promise<void>((resolve) => (started = resolve));
      writeHold = { gate: new Promise<void>((resolve) => (release = resolve)), started };
      return { reached: () => reached, release: () => release() };
    },
    send(text, tab = harness.service) {
      sender = tab;
      turns.push(tab.sendPrompt(text).catch((error: unknown) => void errors.push(error)));
    },
    stop(tab = harness.service) {
      stopped = true;
      tab.abort();
    },
    async reload() {
      for (const tab of tabs.splice(0)) await tab.dispose();
      const next = await openTab();
      tabs.push(next);
      sender = next;
      return next;
    },
    async secondTab() {
      const next = await openTab();
      tabs.push(next);
      return next;
    },
    async editOutside(path, content) {
      const file = vault.getAbstractFileByPath(path);
      if (file) await vault.modify(file as never, content);
      else await vault.create(path, content);
      writes.pop(); // not the agent's write
    },
    async settle() {
      while (turns.length > 0) await turns.shift();
    },
  };
  return harness;
}

function toolCallIds(messages: readonly AgentMessage[]): string[] {
  return messages.flatMap((message) =>
    message.role === "assistant" ? message.content.filter((part) => part.type === "toolCall").map((part) => (part as { id: string }).id) : [],
  );
}

function toolResultIds(messages: readonly AgentMessage[]): string[] {
  return messages.flatMap((message) => (message.role === "toolResult" ? [(message as { toolCallId: string }).toolCallId] : []));
}

/** Every tool call has exactly one result, and no result is without its call. */
export function expectPairedToolCalls(messages: readonly AgentMessage[], where: string): void {
  const calls = toolCallIds(messages).sort();
  const results = toolResultIds(messages).sort();
  expect(results, `${where}: one result per tool call`).toEqual(calls);
}

async function savedMessages(adapter: FakeAdapter, path: string): Promise<AgentMessage[]> {
  const entries = parseSessionEntries(await adapter.read(path));
  return entries.filter((entry) => entry.type === "message").map((entry) => entry.message as AgentMessage);
}

/**
 * The invariants every scenario must keep once it has settled:
 * no turn runs, no approval card waits, every tool call has one result (live
 * and saved), the session file parses, a reload shows the same transcript and
 * the same spend, and no vault write happened after Stop.
 */
export async function assertTurnInvariants(harness: TurnHarness): Promise<void> {
  await harness.settle();
  for (const [index, tab] of harness.tabs.entries()) {
    expect(tab.isTurnInFlight(), `tab ${index}: no turn in flight`).toBe(false);
    expect(tab.isStreaming(), `tab ${index}: not streaming`).toBe(false);
  }
  expect(harness.approval.pending(), "no approval card waits without a turn").toBe(0);
  expect(harness.writes.filter((write) => write.afterStop), "no vault write after Stop").toEqual([]);
  const tab = harness.service;
  const path = tab.getSessionInfo()?.path;
  expectPairedToolCalls(tab.getMessages(), "live");
  if (!path || !(await harness.adapter.exists(path))) return;
  const saved = await savedMessages(harness.adapter, path);
  expectPairedToolCalls(saved, "saved");
  const reloaded = await makeGatewayService({ turns: [], sharedGateway: harness.gateway, adapter: harness.adapter, app: vaultBackedApp().app });
  await reloaded.service.loadSession(path);
  expect(reloaded.service.getMessages().map((message) => message.role), "a reload shows the same transcript").toEqual(tab.getMessages().map((message) => message.role));
  expect(reloaded.service.getSessionUsage().cost.total, "a reload shows the same spend").toBeCloseTo(tab.getSessionUsage().cost.total, 10);
  await reloaded.service.dispose();
}
