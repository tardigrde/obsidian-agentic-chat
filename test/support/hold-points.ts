import { AsyncLocalStorage } from "node:async_hooks";
import { expect } from "vitest";
import { type App } from "obsidian";
import { type AgentMessage } from "@earendil-works/pi-agent-core";
import { type AgentService } from "../../src/agent/agent-service";
import { STOPPED_APPROVAL_REASON, type UserApprovalChoice } from "../../src/agent/tool-call-controller";
import { parseSessionEntries } from "../../src/session/jsonl";
import { type FakeVault } from "../helpers/fake-vault";
import { makeGatewayService, vaultBackedApp, type GatewayServiceOptions } from "./agent-service-harness";
import { type FakeAdapter } from "./fake-adapter";
import { type FakeGateway } from "./fake-gateway";

/**
 * Hold points: stop a turn at a known place, act (Stop, reload, an outside
 * edit, another message), then check the same invariants after
 * every scenario. Spec: logs/factory-v4/specs/D-test-foundations.md (D2).
 *
 * Hold points today:
 * - "stream": a held gateway turn (`held(text(...))`); `gateway.waitForRequests(n)` reaches it, `gateway.release()` ends it.
 * - "approval": the approval card is open; `h.approval.reached()`, then `approve()`, `deny()` or an action.
 * - "write": `h.holdNextWrite()` holds the next tracked write (see `TRACKED_WRITES`).
 */

/** Every call that changes vault files. The harness records each one when it starts and when it ends. */
const TRACKED_WRITES = {
  vault: ["create", "modify", "process", "append", "trash", "createFolder", "createBinary"],
  adapter: ["write", "append", "remove", "rename", "rmdir", "mkdir", "writeBinary", "trashLocal", "trashSystem"],
  // renameFile and processFrontMatter are tracked when the fake app has them (vaultBackedApp does not yet).
  fileManager: ["trashFile", "renameFile", "processFrontMatter"],
} as const;

interface PendingApproval {
  resolve: (choice: UserApprovalChoice) => void;
  settled: boolean;
}

/** One change to the vault, for the "no write after Stop" invariant. */
export interface VaultWrite {
  /** The call: a `FakeVault` method, `adapter.<method>`, or `fileManager.trashFile`. */
  op: string;
  path: string;
  /** Stop had been pressed when the write started. The invariant fails on this. */
  afterStop: boolean;
  /** Set when the write ends: was Stop pressed by then? `undefined` while it runs. A write that started before Stop may finish after it. */
  endedAfterStop?: boolean;
}

export interface TurnHarness {
  gateway: FakeGateway;
  adapter: FakeAdapter;
  vault: FakeVault;
  /** The app the tabs run on: `app.fileManager.trashFile` is tracked too. */
  app: App;
  /** Every live tab; the first is the tab the scenario started in. */
  tabs: AgentService[];
  /** The current tab: the one that sent last, or the last one opened. */
  readonly service: AgentService;
  writes: VaultWrite[];
  approval: {
    /** Resolves when an approval card is open and waits. */
    reached(): Promise<void>;
    approve(): void;
    /** "Allow in this chat": approve, and remember the grant for this tool until the chat ends. */
    approveAlways(): void;
    deny(): void;
    pending(): number;
    /** How many cards have opened so far (a call that needs no card adds none). */
    opened(): number;
  };
  /** The "stream" hold point: wait until the gateway holds chat request `n`. */
  streamReached(n?: number): Promise<void>;
  /** Hold the next vault write ("write" hold point): `reached()` when it starts, `release()` lets it finish. */
  holdNextWrite(): { reached(): Promise<void>; release(): void };
  /** A second message while a turn runs, as the composer sends it (steer). */
  steer(text: string, tab?: AgentService): void;
  /** Start a turn and do not wait for it; `settle()` waits. */
  send(text: string, tab?: AgentService): void;
  /** The user presses Stop. Vault writes after this count as "after Stop". */
  stop(tab?: AgentService): void;
  /** Obsidian reloads: every tab is disposed, a new tab opens the same session on the same files. */
  reload(): Promise<AgentService>;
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
  // How many opened cards a `reached()` call has already returned for. A card that settled
  // before the row asked (Stop, a quick approve) still counts as reached once.
  let acknowledged = 0;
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
  if (options.confirmToolCall) throw new Error("makeTurnHarness: the harness owns the approval card; use h.approval");
  const first = await makeGatewayService({ ...options, app, confirmToolCall });
  const { gateway, adapter, settings } = first;
  const tabs: AgentService[] = [first.service];
  const turns: Array<Promise<void>> = [];
  const errors: unknown[] = [];
  const writes: VaultWrite[] = [];
  let stopped = false;
  let sender: AgentService | undefined;

  let writeHold: { gate: Promise<void>; started: () => void } | undefined;
  // The original, untracked calls: an outside edit must not be a write of the agent, and must not wait on a hold.
  const originals = new Map<string, (...args: unknown[]) => Promise<unknown>>();
  const inside = new AsyncLocalStorage<boolean>();
  const track = (owner: object, method: string, label: string): void => {
    if (typeof (owner as Record<string, unknown>)[method] !== "function") return;
    const original = (owner as Record<string, (...args: unknown[]) => Promise<unknown>>)[method].bind(owner);
    originals.set(label, original);
    (owner as Record<string, unknown>)[method] = async (...args: unknown[]) => {
      // A fake that implements one call with another (adapter.write -> create) is one write for the agent.
      // Limit: a write that a tracked call's own callback starts later (a vault.process transform) counts as part of
      // that call. src/ transforms are pure text functions, so nothing starts one today.
      if (inside.getStore()) return await original(...args);
      const target = args[0] as { path?: string } | string;
      const entry: VaultWrite = { op: label, path: typeof target === "string" ? target : String(target?.path), afterStop: stopped };
      writes.push(entry);
      const hold = writeHold;
      if (hold) {
        writeHold = undefined;
        hold.started();
        await hold.gate;
      }
      try {
        return await inside.run(true, () => original(...args));
      } finally {
        entry.endedAfterStop = stopped;
      }
    };
  };
  // src/ calls these three (src/tools/vault/adapter-trash.ts) but FakeVault.adapter does not have them yet:
  // vault-semantics rows list them in "needs", so adding them there is W3's job, with real-Obsidian values.
  // Here they are plain stand-ins, only so a hold-point row can track the call.
  const fakeAdapter = vault.adapter as unknown as Record<string, (...args: never[]) => Promise<void>>;
  fakeAdapter.append ??= async (path: string, content: string) => {
    const current = (await vault.adapter.exists(path)) ? await vault.adapter.read(path) : "";
    await vault.adapter.write(path, current + content);
  };
  fakeAdapter.remove ??= async (path: string) => {
    if (!(await vault.adapter.exists(path))) throw Object.assign(new Error(`ENOENT: no such file or directory, unlink '${path}'`), { code: "ENOENT" });
    await vault.adapter.rmdir(path, false); // removes a file, also one that is not in the index
  };
  fakeAdapter.trashLocal ??= fakeAdapter.remove;
  for (const method of TRACKED_WRITES.vault) track(vault, method, method);
  for (const method of TRACKED_WRITES.adapter) track(vault.adapter, method, `adapter.${method}`);
  for (const method of TRACKED_WRITES.fileManager) track(app.fileManager, method, `fileManager.${method}`);

  const nextApproval = (): PendingApproval => {
    const open = queue.find((entry) => !entry.settled);
    if (!open) throw new Error("hold point: no approval card is open");
    open.settled = true;
    return open;
  };
  const openTab = async (path: string | undefined): Promise<AgentService> => {
    const next = await makeGatewayService({ ...options, turns: [], sharedGateway: gateway, adapter, settings, app, confirmToolCall });
    if (path) await next.service.loadSession(path);
    return next.service;
  };

  const harness: TurnHarness = {
    gateway,
    adapter,
    vault,
    app,
    tabs,
    get service() {
      return sender && tabs.includes(sender) ? sender : tabs[tabs.length - 1];
    },
    writes,
    errors,
    approval: {
      // One call per card: each call consumes one opened card, in order, so two cards need two calls.
      reached: async () => {
        while (queue.length <= acknowledged) await within(new Promise<void>((resolve) => waiters.push(resolve)), "an approval card");
        acknowledged += 1;
      },
      approve: () => nextApproval().resolve({ approved: true, remember: false }),
      approveAlways: () => nextApproval().resolve({ approved: true, remember: true }),
      deny: () => nextApproval().resolve({ approved: false, remember: false }),
      pending: () => queue.filter((entry) => !entry.settled).length,
      opened: () => queue.length,
    },
    streamReached: (n = 1) => within(gateway.waitForRequests(n), `chat request ${n} at the gateway`, 2000),
    holdNextWrite() {
      let release = () => {};
      let started = () => {};
      const reached = new Promise<void>((resolve) => (started = resolve));
      writeHold = { gate: new Promise<void>((resolve) => (release = resolve)), started };
      return { reached: () => within(reached, "a vault write"), release: () => release() };
    },
    steer(text, tab = harness.service) {
      turns.push(tab.steerPrompt(text).catch((error: unknown) => void errors.push(error)));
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
      const path = harness.service.getSessionInfo()?.path;
      for (const tab of tabs.splice(0)) await tab.dispose();
      const next = await openTab(path);
      tabs.push(next);
      sender = next;
      return next;
    },
    async editOutside(path, content) {
      const file = vault.getAbstractFileByPath(path);
      if (file) await originals.get("modify")?.(file, content);
      else await originals.get("create")?.(path, content);
    },
    async settle() {
      while (turns.length > 0) await turns.shift();
    },
  };
  return harness;
}

/** A hold that is never reached fails with its name, not as a bare test timeout. */
async function within<T>(promise: Promise<T>, what: string, ms = 2000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`hold point: ${what} was not reached within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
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

export interface InvariantOptions {
  /** The row expects a turn to throw (it then checks `harness.errors` itself). */
  allowErrors?: boolean;
  /** The row expects no saved session (nothing reached the session file). */
  noSession?: boolean;
}

/**
 * The invariants every scenario must keep once it has settled: no turn throws,
 * no turn runs in any tab, no approval card waits, every tool call has one
 * result (live in every tab, and saved), every line of the session file is
 * JSON, a reload shows the same transcript (roles and text) and the same
 * spend, and no tracked vault write started after Stop.
 */
export async function assertTurnInvariants(harness: TurnHarness, options: InvariantOptions = {}): Promise<void> {
  await within(harness.settle(), "the end of every turn", 3000);
  if (!options.allowErrors) expect(harness.errors.map(String), "no turn threw").toEqual([]);
  for (const [index, tab] of harness.tabs.entries()) {
    expect(tab.isTurnInFlight(), `tab ${index}: no turn in flight`).toBe(false);
    expectPairedToolCalls(tab.getMessages(), `tab ${index} live`);
  }
  expect(harness.approval.pending(), "no approval card waits without a turn").toBe(0);
  expect(harness.writes.filter((write) => write.afterStop), "no vault write after Stop").toEqual([]);
  const tab = harness.service;
  const path = tab.getSessionInfo()?.path;
  const exists = Boolean(path) && (await harness.adapter.exists(path as string));
  expect(exists, "the session is saved").toBe(!options.noSession);
  if (!exists) return;
  const raw = await harness.adapter.read(path as string);
  const bad = raw.split("\n").filter((line) => line.trim()).filter((line) => {
    try {
      JSON.parse(line);
      return false;
    } catch {
      return true;
    }
  });
  expect(bad, "every saved line is JSON").toEqual([]);
  expectPairedToolCalls(await savedMessages(harness.adapter, path as string), "saved");
  const reloaded = await makeGatewayService({ turns: [], sharedGateway: harness.gateway, adapter: harness.adapter, app: vaultBackedApp().app });
  try {
    await reloaded.service.loadSession(path as string);
    const shape = (messages: readonly AgentMessage[]) => messages.map((message) => `${message.role}:${JSON.stringify((message as { content?: unknown }).content ?? "")}`);
    expect(shape(reloaded.service.getMessages()), "a reload shows the same transcript").toEqual(shape(tab.getMessages()));
    expect(reloaded.service.getSessionUsage().cost.total, "a reload shows the same spend").toBeCloseTo(tab.getSessionUsage().cost.total, 10);
  } finally {
    await reloaded.service.dispose();
  }
}
