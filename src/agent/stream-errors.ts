import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
  type StopReason,
} from "@earendil-works/pi-ai";

export const NO_PROFILE_KEY_MESSAGE =
  "Nothing was sent: the model profile of this request was deleted, changed to another server, or has no API key. Check Settings → Models, or pick a profile with /model.";

/** End `outer` with an error message that carries no content and no cost. */
export function pushStreamError(outer: AssistantMessageEventStream, model: Model<Api>, reason: StopReason, errorMessage: string): void {
  const dummy: AssistantMessage = {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: reason,
    errorMessage,
    timestamp: Date.now(),
  };
  outer.push({ type: "error", reason: reason as never, error: dummy } as never);
  outer.end(dummy);
}

/** A stream that already failed: for a request that must not be sent. */
export function failedStream(model: Model<Api>, errorMessage: string): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  pushStreamError(stream, model, "error", errorMessage);
  return stream;
}
