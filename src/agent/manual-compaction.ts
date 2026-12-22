import type { ManualCompactionResult } from "./conversation-compaction";

/** Owns the one manual /compact pass in flight, its Stop controller, and the running state. */
export class AgentManualCompaction {
  private controller: AbortController | null = null;

  constructor(
    private readonly compact: (instructions: string | undefined, signal: AbortSignal) => Promise<ManualCompactionResult>,
    private readonly notify: () => void,
    /** The pass ended: what waited for it (a subagent report) may go on. */
    private readonly settled: () => void,
  ) {}

  get isRunning(): boolean {
    return this.controller !== null;
  }

  async run(instructions?: string): Promise<ManualCompactionResult> {
    if (this.controller) {
      return {
        compacted: false,
        message: "A compaction is already running. Wait for it to finish, then run /compact again.",
      };
    }
    const controller = new AbortController();
    this.controller = controller;
    this.notify();
    try {
      return await this.compact(instructions, controller.signal);
    } finally {
      if (this.controller === controller) this.controller = null;
      // First what waited: a report turn starts here, so the composer keeps its queued prompt for after it.
      this.settled();
      this.notify();
    }
  }

  /** Stop the pass in flight; false when there is none. */
  abort(): boolean {
    this.controller?.abort();
    return this.controller !== null;
  }
}
