import type { App } from "obsidian";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { AgenticChatSettings } from "../settings-schema";
import type { ObsidianSessionManager } from "../session/session-manager";
import type { ToolApprovalRequest, UserApprovalChoice } from "./tool-call-controller";
import type { SummarizeFn } from "./compaction-runtime";
import type { AskUserHandler } from "../tools/ask-user-tool";
import type { WebFetcher } from "../tools/web-fetch";
import type { ToolArtifactStoreLike } from "../artifacts/tool-artifact-store";
import type { PluginCatalog } from "../plugins/service";
import type { AgentMode } from "./modes";

/** Everything AgentService needs from the host plugin or a test fixture. */
export interface AgentServiceOptions {
  app: App;
  getSettings: () => AgenticChatSettings;
  /** Shared runtime posture; defaults to Safe for headless services. */
  getMode?: () => AgentMode;
  sessionManager: ObsidianSessionManager;
  /** Resolve an "ask" approval gate; returns the user's decision. */
  confirmToolCall: (request: ToolApprovalRequest, signal?: AbortSignal) => Promise<UserApprovalChoice>;
  /** Injected for tests; production streams through the pi-ai Models runtime. */
  streamFn?: StreamFn;
  /**
   * Disable the loop guard for scripted e2e runs: the guard would soft-stop a
   * scripted stream that repeats an identical tool batch, failing the spec
   * with an unrelated-looking transcript divergence.
   */
  loopGuardDisabled?: boolean;
  /** Injected for tests; production summarizes through the chat stream runtime. */
  summarize?: SummarizeFn;
  /** Injected for tests; production wraps Obsidian's `requestUrl` for the web tools. */
  webFetch?: WebFetcher;
  /** Injected for tests; production wraps Obsidian's `requestUrl` plus observability proxy settings. */
  observabilityFetch?: WebFetcher;
  /** Resolve an agent clarification question through the chat UI. */
  askUser?: AskUserHandler;
  /** Persist settings when runtime-managed credentials, such as MCP OAuth tokens, rotate. */
  saveSettings?: () => void | Promise<void>;
  /** Store large tool outputs so the transcript can reference them by id. */
  artifactStore?: ToolArtifactStoreLike;
  /** Shared plugin catalog: one cache for settings, the runtime, and MCP tools. */
  pluginService?: PluginCatalog;
}
