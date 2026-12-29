import type { Agent } from "@earendil-works/pi-agent-core";
import type { ResolvedChildModel } from "../agent/child-model";
import { trackUntilSettled } from "../utils/async";
import type { SubagentChildStatus, SubagentDetails } from "./subagent-types";

/** Finished children kept per chat tab for `action: "continue"`; the oldest is dropped. */
export const MAX_RETAINED_CHILDREN = 10;

/** A finished child kept for a follow-up (`action: "continue"`). */
export interface RetainedChild {
  id: string;
  agent: string;
  child: Agent;
}

/**
 * Per-service subagent state: live stop hooks, error details awaiting the
 * tool-call controller, and retained children. Each `AgentSubagentRuntime`
 * (and therefore each chat service) owns one, so equal tool-call ids in
 * different services never collide.
 */
export class SubagentRegistry {
  readonly pinned = new WeakMap<Agent, ResolvedChildModel>(); // starts on a named profile, for `continue`
  readonly destinations = new WeakMap<Agent, string>(); // provider+origin when the child first ran
  private readonly activeStops = new Map<string, () => void>();
  /** Why a child was stopped, when it was not the user (the spend cap, a session change). */
  private readonly stopReasons = new Map<string, string>();
  private readonly pendingErrorDetails = new Map<string, SubagentDetails>();
  private readonly retained = new Map<string, RetainedChild>();
  /** Bumped when the session is cleared or replaced: a child from before never reports into the new one. */
  private gen = 0;

  get generation(): number {
    return this.gen;
  }

  /** Children running in the background, by child id (U5 #1). */
  private readonly running = new Map<string, SubagentChildStatus>();
  /** Background runs still settling, so a closing tab can wait for them. */
  private readonly inFlight = new Set<Promise<void>>();
  private childCounter = 0;

  /** Track one background run until it settles. */
  trackRun(run: Promise<void>): void {
    trackUntilSettled(this.inFlight, run);
  }

  /** Wait until every tracked background run has settled. */
  async whenIdle(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.allSettled([...this.inFlight]);
  }

  markRunning(id: string, status: SubagentChildStatus): void {
    this.running.set(id, status);
  }

  markSettled(id: string): void {
    this.running.delete(id);
  }

  isRunning(id: string): boolean {
    return this.running.has(id.trim());
  }

  get runningCount(): number {
    return this.running.size;
  }

  runningChildren(): SubagentChildStatus[] {
    return [...this.running.values()];
  }

  retainedIds(): string[] {
    return [...this.retained.keys()];
  }

  /**
   * Stop every running child. A child belongs to its tab's agent: closing the
   * tab, loading another session in it, or a reload stops its children.
   */
  abortAll(reason?: string): void {
    for (const id of [...this.activeStops.keys()]) this.abort(id, reason);
    this.activeStops.clear();
  }

  /** A fresh, short child id (`sa-3`); `history` is the chat, whose ids a reload forgot. */
  nextChildId(history = ""): string {
    for (const [, used] of history.matchAll(/\bsa-(\d+)\b/g)) this.childCounter = Math.max(this.childCounter, Number(used));
    this.childCounter += 1;
    return `sa-${this.childCounter}`;
  }

  /** Keep a child for later follow-ups; the oldest beyond the limit is dropped. */
  retain(entry: RetainedChild): void {
    this.retained.delete(entry.id);
    this.retained.set(entry.id, entry);
    while (this.retained.size > MAX_RETAINED_CHILDREN) {
      const oldest = this.retained.keys().next().value;
      if (oldest === undefined) break;
      this.retained.delete(oldest);
    }
  }

  retainedChild(id: string): RetainedChild | undefined {
    return this.retained.get(id.trim());
  }

  get retainedCount(): number {
    return this.retained.size;
  }

  /** The active session changed: its children may not be continued from another one. */
  clearRetained(): void {
    this.retained.clear();
  }

  setActiveStop(id: string, stop: () => void): void {
    this.activeStops.set(id, stop);
  }

  deleteActiveStop(id: string): void {
    this.activeStops.delete(id);
  }

  /** Stop one child by id. Other services with the same id are untouched. */
  abort(id: string, reason?: string): void {
    if (reason && this.activeStops.has(id)) this.stopReasons.set(id, reason);
    this.activeStops.get(id)?.();
    this.activeStops.delete(id);
  }

  /** The reason a stopped child settles with; "Stopped by user" when none was given. */
  takeStopReason(id: string): string {
    const reason = this.stopReasons.get(id);
    this.stopReasons.delete(id);
    return reason ?? "Stopped by user";
  }

  setPendingErrorDetails(id: string, details: SubagentDetails): void {
    this.pendingErrorDetails.set(id, details);
  }

  takePendingErrorDetails(id: string): SubagentDetails | undefined {
    const details = this.pendingErrorDetails.get(id);
    if (details) this.pendingErrorDetails.delete(id);
    return details;
  }

  clearPendingErrorDetails(id?: string): void {
    if (id) this.pendingErrorDetails.delete(id);
    else this.pendingErrorDetails.clear();
  }

  /** Drop all state. Used when a session is cleared or replaced: running children stop first. */
  clear(): void {
    this.gen += 1;
    this.abortAll();
    this.running.clear();
    this.pendingErrorDetails.clear();
    this.retained.clear();
  }

  get pendingErrorCount(): number {
    return this.pendingErrorDetails.size;
  }

  get activeStopCount(): number {
    return this.activeStops.size;
  }
}
