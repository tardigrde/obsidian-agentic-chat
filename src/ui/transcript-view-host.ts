import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { App, Component } from "obsidian";
import type { SubagentTranscriptEntry } from "../tools/subagent-tool";

/** What the transcript needs from the chat view that owns it. */
export interface TranscriptViewHost {
  readonly app: App;
  /** Owns the markdown rendered into assistant bubbles. */
  readonly component: Component;
  renderEmptyState(): void;
  /** Draw the queued messages below a rebuilt chat. */
  renderQueue?(): void;
  beginEdit(index: number, text: string, el: HTMLElement): void;
  retryLast(messageId?: number): void;
  abortSubagentChild(id: string): void;
  openSubagentReport?(artifactId: string, title: string): void;
  /** The vault-relative path where a stored report artifact lives (#783). */
  artifactPath?(artifactId: string): string | undefined;
  loadSubagentTimeline?(artifactId: string): Promise<SubagentTranscriptEntry[]>;
  /** Whether a background child of this chat still runs; a replayed row without one is interrupted. */
  isSubagentRunning?(childId: string): boolean;
  subagentReports?(): AgentMessage[];
  /** Whether the tab that owns this transcript has a turn in flight. */
  isStreaming?(): boolean;
  isWebEnabled?(): boolean;
}
