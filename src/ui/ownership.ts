import type { AgentService } from "../agent/agent-service";

/**
 * Snapshot of the active chat at the moment an async UI command begins.
 *
 * Separates two scopes explicitly:
 * - `isSameConversation()` — safe for **Settle** work on the captured service
 *   (diagnostics, session cleanup) as long as that service has not swapped or
 *   rewound to a different conversation.
 * - `isCurrentView()` — safe for **Commit** work on the visible pane (DOM
 *   rendering, modals, notices tied to the current pane) only while the same
 *   service is still the active tab and still on the same conversation.
 */
export interface ChatViewBinding {
  readonly service: AgentService;
  readonly sessionToken: number;
  isSameConversation(): boolean;
  isCurrentView(): boolean;
  ifCurrent: (action: () => void) => boolean;
}

export function bindChatContext(
  ctx: {
    readonly service: AgentService;
    readonly isViewClosed?: () => boolean;
    readonly openGeneration?: () => number;
  },
  service: AgentService = ctx.service,
): ChatViewBinding {
  const lifetime = createViewLifetime(ctx.isViewClosed, ctx.openGeneration);
  const readToken = (): number | undefined =>
    typeof service.getSessionToken === "function" ? service.getSessionToken() : undefined;
  const sessionToken = readToken() ?? -1;
  const isSameConversation = (): boolean => (readToken() ?? -1) === sessionToken;
  const isCurrentView = (): boolean => lifetime.isLive() && ctx.service === service && isSameConversation();
  return {
    service,
    sessionToken,
    isSameConversation,
    isCurrentView,
    ifCurrent(action: () => void): boolean {
      if (!isCurrentView()) return false;
      action();
      return true;
    },
  };
}

/**
 * Lifetime guard for view-level async work (such as restoring saved tabs) that
 * must stop if the view closes or reopens under a new open generation.
 */
export interface ViewLifetime {
  isLive(): boolean;
}

export function createViewLifetime(
  isClosed: (() => boolean) | undefined,
  openGeneration: (() => number) | undefined,
): ViewLifetime {
  const generation = openGeneration?.();
  return {
    isLive(): boolean {
      if (isClosed?.() === true) return false;
      if (generation !== undefined && openGeneration?.() !== generation) return false;
      return true;
    },
  };
}

/**
 * Per-tab preparation lease returned by `TabPrepTracker.acquire`.
 * - `isCancelled()` is true once Stop has been pressed on this tab since acquire.
 * - `release()` clears ownership only if this lease still owns the tab, so an
 *   older send or a steer can never clear a newer send's guard.
 */
export interface TabPrepLease {
  isCancelled(): boolean;
  release(): void;
}

interface TabPrepEntry {
  owner: symbol | null;
  stops: number;
}

/** Tracks per-tab prompt preparation ownership and Stop generations. */
export class TabPrepTracker {
  private readonly entries = new WeakMap<object, TabPrepEntry>();

  isActive(state: object): boolean {
    return this.entryOf(state).owner !== null;
  }

  cancel(state: object): void {
    this.entryOf(state).stops += 1;
  }

  acquire(state: object, claimOwner: boolean): TabPrepLease {
    const entry = this.entryOf(state);
    const stopsBefore = entry.stops;
    const owner = claimOwner ? Symbol("send") : null;
    if (owner) entry.owner = owner;
    return {
      isCancelled: () => entry.stops !== stopsBefore,
      release: () => {
        if (owner && entry.owner === owner) entry.owner = null;
      },
    };
  }

  private entryOf(state: object): TabPrepEntry {
    let entry = this.entries.get(state);
    if (!entry) {
      entry = { owner: null, stops: 0 };
      this.entries.set(state, entry);
    }
    return entry;
  }
}
