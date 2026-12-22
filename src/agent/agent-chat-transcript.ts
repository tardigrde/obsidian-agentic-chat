import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ChatTranscript } from "../session/chat-transcript";

export interface AgentChatTranscriptOptions {
  messages: () => AgentMessage[];
  chatTranscript: (extraMessages: readonly AgentMessage[]) => ChatTranscript;
  revision: () => number;
}

/** Reads the chat window's full branch transcript without changing the model context. */
export class AgentChatTranscript {
  constructor(private readonly options: AgentChatTranscriptOptions) {}

  snapshot(): ChatTranscript {
    return this.options.chatTranscript(this.options.messages());
  }

  messages(): AgentMessage[] {
    return this.snapshot().messages;
  }

  revision(): number {
    return this.options.revision();
  }
}
