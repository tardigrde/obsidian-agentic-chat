import type { Agent, AgentMessage } from "@earendil-works/pi-agent-core";
import type { PromptTurnRun } from "./prompt-turn-runtime";
import { isSubagentReportMessage } from "./subagent-reports";

/**
 * Owns the user text that was queued into a running turn but never reached the
 * model. pi polls its steering and follow-up queues only between model turns,
 * so a run that ends early (stop, loop guard, spend cap) or a steer that lands
 * after the last poll leaves messages queued, and the next prompt would deliver
 * them as new. Every path that ends a run drains the queues here; the composer
 * takes the text back.
 */
export class AgentSteeringQueue {
  private readonly undelivered: string[] = [];
  /** Subagent reports drained with the queue: they go back to the report delivery, never to the composer. */
  private readonly drainedReports: AgentMessage[] = [];
  /** Monotonic revision bumped whenever the user submits new text so Auto checks never outrace a steer. */
  private inputVersion = 0;
  /** Number of user send/steer submissions currently awaiting async context preparation. */
  private preparingInputs = 0;

  noteUserInput(): void {
    this.inputVersion += 1;
  }

  beginPreparingInput(): () => void {
    this.inputVersion += 1;
    this.preparingInputs += 1;
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.preparingInputs = Math.max(0, this.preparingInputs - 1);
    };
  }

  isPreparingInput(): boolean {
    return this.preparingInputs > 0;
  }

  getInputVersion(): number {
    return this.inputVersion;
  }

  /** Each drained report is returned once. */
  takeDrainedReports(): AgentMessage[] {
    return this.drainedReports.splice(0);
  }

  /** User messages that never reached a run: their text goes back to the composer. */
  keepUndelivered(messages: AgentMessage[]): void {
    for (const message of messages) {
      const text = queuedUserText(message);
      if (text) this.undelivered.push(text);
    }
  }

  /** Each undelivered text is returned once; the UI puts it back in the composer. */
  takeUndelivered(): string[] {
    return this.undelivered.splice(0);
  }

  /**
   * The one stop policy: clear the queues first, then abort, so a queued
   * message cannot drain into the next run.
   */
  stop(agent: Agent): void {
    this.drain(agent);
    agent.abort();
  }

  /**
   * Drain the idle agent before and after `run`, inside the prompt turn, so
   * the UI sees the undelivered text on the run's settle notification.
   */
  settling(run: PromptTurnRun): PromptTurnRun {
    return async (agent, waiting) => {
      this.drain(agent);
      try {
        await run(agent, waiting);
      } finally {
        if (!agent.state.isStreaming) this.drain(agent);
      }
    };
  }

  /** Empty both queues and keep the user text they carried as undelivered. */
  private drain(agent: Agent): void {
    if (!agent.hasQueuedMessages()) return;
    const { steeringMode, followUpMode } = agent;
    // "all" makes peek return the whole queue, not just its head.
    agent.steeringMode = "all";
    agent.followUpMode = "all";
    try {
      const steering = agent.peekQueuedMessages();
      agent.clearSteeringQueue();
      // With an empty steering queue both peeks return the follow-ups.
      const queued = new Set([...steering, ...agent.peekQueuedMessages()]);
      agent.clearAllQueues();
      for (const message of queued) {
        if (isSubagentReportMessage(message)) {
          this.drainedReports.push(message);
          continue;
        }
        const text = queuedUserText(message);
        if (text) this.undelivered.push(text);
      }
    } finally {
      agent.steeringMode = steeringMode;
      agent.followUpMode = followUpMode;
    }
  }
}

function queuedUserText(message: AgentMessage): string {
  if (message.role !== "user") return "";
  if (typeof message.content === "string") return message.content.trim();
  return message.content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n")
    .trim();
}
