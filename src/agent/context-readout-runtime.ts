import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { AgentRuntimeResourceState } from "./runtime-resource-state";
import type { CachedContextOverheadCounter, ContextReadout } from "./readouts";
import type { AgenticChatSettings } from "../settings-schema";
import { agentContextOverheadTokens, agentContextReadout } from "./service-readouts";

export interface AgentContextReadoutRuntimeOptions {
  getSettings: () => AgenticChatSettings;
  getAgentModel: () => Model<Api> | undefined;
  getAgentTools: () => readonly AgentTool[];
  getMessages: () => AgentMessage[];
  getActiveModelId: () => string;
  runtimeResources: Pick<AgentRuntimeResourceState, "composeSystemPrompt" | "contextParts">;
  contextOverhead: CachedContextOverheadCounter;
}

/** Estimates the next request's context load from the chat's own model and resources. */
export class AgentContextReadoutRuntime {
  constructor(private readonly options: AgentContextReadoutRuntimeOptions) {}

  getReadout(): ContextReadout | undefined {
    const settings = this.options.getSettings();
    const model = this.options.getAgentModel();
    if (!model) return undefined;
    const tools = this.options.getAgentTools();
    return agentContextReadout({
      messages: this.options.getMessages(),
      model,
      settings,
      systemPrompt: this.options.runtimeResources.composeSystemPrompt(settings, this.options.getActiveModelId()),
      tools: [...tools],
      parts: this.options.runtimeResources.contextParts(settings, tools),
    }, this.options.contextOverhead);
  }

  getOverheadTokens(): number {
    const settings = this.options.getSettings();
    return agentContextOverheadTokens({
      settings,
      systemPrompt: this.options.runtimeResources.composeSystemPrompt(settings, this.options.getActiveModelId()),
      tools: [...this.options.getAgentTools()],
    }, this.options.contextOverhead);
  }

  getFraction(): number | undefined {
    return this.getReadout()?.fraction;
  }
}
