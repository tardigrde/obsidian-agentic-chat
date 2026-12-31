import { describe, expect, it, vi } from "vitest";
import type { AgentService } from "../../../src/agent/agent-service";
import { bindChatContext, createViewLifetime, TabPrepTracker } from "../../../src/ui/ownership";
import { ChatActions } from "../../../src/ui/chat-actions";
import { drawOnlyWhileOpen, type SlashContext } from "../../../src/ui/slash/context";

function fakeService(token: number): { service: AgentService; setToken(next: number): void } {
  let current = token;
  return {
    service: { getSessionToken: () => current } as unknown as AgentService,
    setToken(next: number) {
      current = next;
    },
  };
}

describe("ownership helpers", () => {
  it("/sessions still shows its messages after the view closed and reopened", async () => {
    let closed = false;
    let generation = 1;
    const renderErrorMessage = vi.fn();
    const slashCtx = (): SlashContext =>
      drawOnlyWhileOpen({
        isViewClosed: () => closed,
        openGeneration: () => generation,
        clearEmptyState: () => {},
        renderErrorMessage,
        createSessionWorkflow: () => actions.createSessionWorkflow(),
        workflowRenderer: () => actions.workflowRenderer(),
      } as unknown as SlashContext);
    const actions: ChatActions = new ChatActions({ slashCtx, isClosed: () => closed, openGeneration: () => generation } as unknown as ConstructorParameters<typeof ChatActions>[0]);
    await actions.runSessions("clear");
    expect(renderErrorMessage).toHaveBeenCalledTimes(1);
    expect(actions.createSessionWorkflow()).toBe(actions.createSessionWorkflow());
    closed = true;
    generation = 2;
    closed = false;
    await actions.runSessions("clear");
    expect(renderErrorMessage).toHaveBeenCalledTimes(2);
  });

  it("a command of a view that closed draws nothing in the reopened view; a new command does", () => {
    let closed = false;
    let generation = 1;
    const renderInfoMessage = vi.fn();
    const showCompactionResult = vi.fn(() => true);
    const command = () => drawOnlyWhileOpen({ isViewClosed: () => closed, openGeneration: () => generation, renderInfoMessage, showCompactionResult } as unknown as SlashContext);
    const earlier = command();
    closed = true;
    earlier.renderInfoMessage("late", []);
    closed = false;
    generation = 2;
    earlier.renderInfoMessage("later", []);
    expect(earlier.showCompactionResult("late")).toBe(false);
    expect(renderInfoMessage).not.toHaveBeenCalled();
    command().renderInfoMessage("new", []);
    expect(renderInfoMessage).toHaveBeenCalledTimes(1);
  });

  it("separates Commit (isCurrentView) from Settle (isSameConversation) across tab switches and swaps", () => {
    const tab1 = fakeService(1);
    const tab2 = fakeService(1);
    let active = tab1.service;
    const ctx = {
      get service() {
        return active;
      },
    };

    const scope = bindChatContext(ctx);
    expect(scope.isSameConversation()).toBe(true);
    expect(scope.isCurrentView()).toBe(true);

    // Tab switch: Commit to visible pane is blocked, but Settle on Tab 1's conversation is still valid.
    active = tab2.service;
    expect(scope.isSameConversation()).toBe(true);
    expect(scope.isCurrentView()).toBe(false);
    const rendered = vi.fn();
    expect(scope.ifCurrent(rendered)).toBe(false);
    expect(rendered).not.toHaveBeenCalled();

    // Switching back restores Commit; swapping Tab 1's conversation invalidates both scopes.
    active = tab1.service;
    expect(scope.ifCurrent(rendered)).toBe(true);
    expect(rendered).toHaveBeenCalledTimes(1);

    tab1.setToken(2);
    expect(scope.isSameConversation()).toBe(false);
    expect(scope.isCurrentView()).toBe(false);
  });

  it("invalidates isCurrentView when the owning view closes or reopens even if ctx.service falls back", () => {
    const tab1 = fakeService(1);
    let closed = false;
    let gen = 1;
    const scope = bindChatContext({
      get service() {
        return tab1.service;
      },
      isViewClosed: () => closed,
      openGeneration: () => gen,
    });
    expect(scope.isCurrentView()).toBe(true);
    closed = true;
    expect(scope.isCurrentView()).toBe(false);
    expect(scope.isSameConversation()).toBe(true);

    closed = false;
    gen = 2;
    expect(scope.isCurrentView()).toBe(false);
  });

  it("stops ViewLifetime on close or openGeneration bump", () => {
    let closed = false;
    let gen = 3;
    const lifetime = createViewLifetime(
      () => closed,
      () => gen,
    );
    expect(lifetime.isLive()).toBe(true);
    gen = 4;
    expect(lifetime.isLive()).toBe(false);

    const closedLife = createViewLifetime(
      () => closed,
      () => gen,
    );
    expect(closedLife.isLive()).toBe(true);
    closed = true;
    expect(closedLife.isLive()).toBe(false);
  });

  it("releases TabPrepTracker leases only for their own owner and tracks Stop cancellations", () => {
    const tracker = new TabPrepTracker();
    const state = {};
    const first = tracker.acquire(state, true);
    expect(tracker.isActive(state)).toBe(true);
    expect(first.isCancelled()).toBe(false);

    // A steer lease does not take or clear send ownership.
    const steer = tracker.acquire(state, false);
    steer.release();
    expect(tracker.isActive(state)).toBe(true);

    // A newer send replaces ownership; releasing the stale send must not clear the newer send.
    const second = tracker.acquire(state, true);
    first.release();
    expect(tracker.isActive(state)).toBe(true);

    // Stop cancels in-flight leases; releasing the active owner clears the guard.
    tracker.cancel(state);
    expect(second.isCancelled()).toBe(true);
    second.release();
    expect(tracker.isActive(state)).toBe(false);
  });
});
