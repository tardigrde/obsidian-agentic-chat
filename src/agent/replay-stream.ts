import { CHILD_PROMPT_OPENING } from "./subagents";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  getCurrentTools,
  type AssistantMessage,
  type JsonObject,
  type StopReason,
  type ToolCall,
  type Usage,
} from "@earendil-works/pi-ai";
import { sleepWithAbort } from "./error-classifier";
import { textContent } from "../tools/result";

export type ReplayStopReason = Extract<StopReason, "stop" | "length" | "toolUse" | "error" | "aborted">;

export interface ReplayUsage extends Partial<Omit<Usage, "cost">> {
  cost?: Partial<Usage["cost"]>;
}

export interface ReplayTurn {
  /** Optional human label for the scripted turn, useful in failing replay assertions. */
  label?: string;
  content: AssistantMessage["content"];
  stopReason?: ReplayStopReason;
  errorMessage?: string;
  usage?: ReplayUsage;
  timestamp?: number;
  /** Emit text/tool-call update events instead of only start + done/error. */
  emitUpdates?: boolean;
  /** Delay before the terminal done/error event. */
  delayMs?: number;
  /** Delay between update events when emitUpdates is enabled. */
  updateDelayMs?: number;
  /** Hold the terminal event until the harness releases it. */
  hold?: boolean;
  /**
   * Who takes this turn. Background children (U5 #1) call the model while the
   * parent goes on, so the order of calls is not the order of the script: a
   * marked turn goes to the next call of that kind. Unmarked turns go in order.
   */
  caller?: "parent" | "child";
}

export interface ReplayStreamCall {
  index: number;
  label?: string;
  model: string;
  provider: string;
  api: string;
  systemPrompt: string;
  messageCount: number;
  toolNames: string[];
}

export interface ReplayStreamOptions {
  /**
   * What to do when the agent asks for more turns than scripted.
   * "error" catches drift; "repeat-last" preserves older terse unit-test behavior.
   */
  missingTurn?: "error" | "repeat-last";
  /** Start replaying from this absolute turn index. Used when a harness rebuilds the stream function mid-session. */
  initialTurnIndex?: number;
  now?: () => number;
  onCall?: (call: ReplayStreamCall) => void;
  /** Resolve when a `hold` turn may finish. */
  waitForRelease?: () => Promise<void>;
}

export interface ReplayStreamController {
  streamFn: StreamFn;
  readonly calls: ReplayStreamCall[];
  remainingTurns: () => number;
}

export function createReplayStreamController(
  turns: readonly ReplayTurn[],
  options: ReplayStreamOptions = {},
): ReplayStreamController {
  const used = new Set<number>();
  for (let index = 0; index < Math.max(0, options.initialTurnIndex ?? 0); index += 1) used.add(index);
  let callCount = used.size;
  const calls: ReplayStreamCall[] = [];
  const now = options.now ?? (() => Date.now());

  const streamFn: StreamFn = ((model, context, streamOptions) => {
    const stream = createAssistantMessageEventStream();
    if (streamOptions?.signal?.aborted) {
      // Like a real provider: a request whose signal is already aborted sends nothing and uses no scripted turn.
      const aborted = createMissingReplayTurnMessage(model, callCount, now);
      const cut: AssistantMessage = { ...aborted, content: [], stopReason: "aborted" };
      delete (cut as { errorMessage?: string }).errorMessage;
      queueMicrotask(() => {
        stream.push({ type: "error", reason: "aborted", error: cut });
        stream.end(cut);
      });
      return stream;
    }
    const caller = getCurrentSystemPrompt(context.messages).startsWith(CHILD_PROMPT_OPENING) ? "child" : "parent";
    const picked = turns.findIndex((turn, index) => !used.has(index) && (turn.caller === undefined || turn.caller === caller));
    const callIndex = picked >= 0 ? picked : callCount;
    if (picked >= 0) used.add(picked);
    callCount += 1;
    const scripted = picked >= 0 ? turns[picked] : selectTurn(turns, turns.length, options.missingTurn ?? "error");

    const call: ReplayStreamCall = {
      index: callIndex,
      label: scripted?.label,
      model: model.id,
      provider: model.provider,
      api: model.api,
      // pi 1.0.0 hands stream functions a `TranscriptContext` that only has
      // `messages`: the prompt and tool set are replayed out of the system
      // messages rather than read off dedicated fields.
      systemPrompt: getCurrentSystemPrompt(context.messages),
      messageCount: context.messages.length,
      toolNames: getCurrentTools(context.messages).map((tool) => tool.name),
    };
    calls.push(call);
    options.onCall?.(call);

    const message = scripted
      ? createReplayAssistantMessage(model, scripted, now)
      : createMissingReplayTurnMessage(model, callIndex, now);

    queueMicrotask(() => {
      void emitReplayTurn(stream, message, scripted, options.waitForRelease, streamOptions?.signal);
    });
    return stream;
  });

  return {
    streamFn,
    calls,
    remainingTurns: () => Math.max(turns.length - used.size, 0),
  };
}

export function replayTextTurn(text: string, options: Omit<ReplayTurn, "content"> = {}): ReplayTurn {
  return { ...options, content: [textContent(text)], stopReason: options.stopReason ?? "stop" };
}

export function replayToolCallTurn(
  id: string,
  name: string,
  args: JsonObject,
  options: Omit<ReplayTurn, "content"> = {},
): ReplayTurn {
  return {
    ...options,
    content: [{ type: "toolCall", id, name, arguments: cloneJsonObject(args) }],
    stopReason: options.stopReason ?? "toolUse",
  };
}

/**
 * One model message with text and tool calls in the order given, as real
 * models write them: `Retrying those:` then a `web_search` call (U4 #1).
 * Ends with `toolUse` when it has a call, else `stop`.
 */
export function replayMixedTurn(
  parts: Array<{ text: string } | { id: string; name: string; args: JsonObject }>,
  options: Omit<ReplayTurn, "content"> = {},
): ReplayTurn {
  const content: AssistantMessage["content"] = parts.map((part) =>
    "text" in part ? textContent(part.text) : { type: "toolCall" as const, id: part.id, name: part.name, arguments: cloneJsonObject(part.args) },
  );
  const hasCall = content.some((block) => block.type === "toolCall");
  return { ...options, content, stopReason: options.stopReason ?? (hasCall ? "toolUse" : "stop") };
}

export function replayErrorTurn(errorMessage: string, options: Omit<ReplayTurn, "content" | "stopReason"> = {}): ReplayTurn {
  return { ...options, content: [], stopReason: "error", errorMessage };
}

function selectTurn(
  turns: readonly ReplayTurn[],
  callIndex: number,
  missingTurn: Required<ReplayStreamOptions>["missingTurn"],
): ReplayTurn | undefined {
  const turn = turns[callIndex];
  if (turn || missingTurn === "error") return turn;
  return turns[turns.length - 1];
}

function createReplayAssistantMessage(
  model: Parameters<StreamFn>[0],
  turn: ReplayTurn,
  now: () => number,
): AssistantMessage {
  const content = cloneContent(turn.content);
  const stopReason = turn.stopReason ?? (content.some((block) => block.type === "toolCall") ? "toolUse" : "stop");
  return {
    role: "assistant",
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: replayUsage(turn.usage),
    stopReason,
    errorMessage: turn.errorMessage,
    timestamp: turn.timestamp ?? now(),
  };
}

function createMissingReplayTurnMessage(
  model: Parameters<StreamFn>[0],
  callIndex: number,
  now: () => number,
): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: replayUsage(),
    stopReason: "error",
    errorMessage: `No scripted replay stream turn at index ${callIndex}.`,
    timestamp: now(),
  };
}

async function emitReplayTurn(
  stream: ReturnType<typeof createAssistantMessageEventStream>,
  message: AssistantMessage,
  turn: ReplayTurn | undefined,
  waitForRelease?: () => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  const partial: AssistantMessage = { ...message, content: [] };
  stream.push({ type: "start", partial });
  try {
    if (turn?.emitUpdates) {
      await emitContentUpdates(stream, partial, message.content, turn.updateDelayMs ?? 0, signal);
    }
    if (turn?.hold && waitForRelease) await untilReleasedOrAborted(waitForRelease, signal);
    await wait(turn?.delayMs ?? 0, signal);
  } catch {
    const aborted: AssistantMessage = { ...message, content: [], stopReason: "aborted" };
    stream.push({ type: "error", reason: "aborted", error: aborted });
    stream.end(aborted);
    return;
  }
  if (signal?.aborted) {
    const aborted: AssistantMessage = { ...message, content: [], stopReason: "aborted" };
    stream.push({ type: "error", reason: "aborted", error: aborted });
    stream.end(aborted);
    return;
  }
  if (message.stopReason === "error" || message.stopReason === "aborted") {
    stream.push({ type: "error", reason: message.stopReason, error: message });
  } else {
    // `pending` only occurs on partial streaming messages; replayed turns are
    // always completed. Map it defensively to a terminal done reason.
    stream.push({
      type: "done",
      reason: message.stopReason === "pending" ? "stop" : message.stopReason,
      message,
    });
  }
  stream.end(message);
}

async function emitContentUpdates(
  stream: ReturnType<typeof createAssistantMessageEventStream>,
  partial: AssistantMessage,
  content: AssistantMessage["content"],
  updateDelayMs: number,
  signal?: AbortSignal,
): Promise<void> {
  for (const block of content) {
    if (block.type === "text") {
      const contentIndex = partial.content.length;
      const partialBlock = { type: "text" as const, text: "" };
      partial.content.push(partialBlock);
      stream.push({ type: "text_start", contentIndex, partial: cloneAssistant(partial) });
      await wait(updateDelayMs, signal);
      partialBlock.text = block.text;
      stream.push({ type: "text_delta", contentIndex, delta: block.text, partial: cloneAssistant(partial) });
      await wait(updateDelayMs, signal);
      stream.push({ type: "text_end", contentIndex, content: block.text, partial: cloneAssistant(partial) });
      await wait(updateDelayMs, signal);
      continue;
    }
    if (block.type === "thinking") {
      const contentIndex = partial.content.length;
      const partialBlock = { type: "thinking" as const, thinking: "" };
      partial.content.push(partialBlock);
      stream.push({ type: "thinking_start", contentIndex, partial: cloneAssistant(partial) });
      await wait(updateDelayMs, signal);
      partialBlock.thinking = block.thinking;
      stream.push({ type: "thinking_delta", contentIndex, delta: block.thinking, partial: cloneAssistant(partial) });
      await wait(updateDelayMs, signal);
      stream.push({ type: "thinking_end", contentIndex, content: block.thinking, partial: cloneAssistant(partial) });
      await wait(updateDelayMs, signal);
      continue;
    }
    const contentIndex = partial.content.length;
    const partialBlock: ToolCall = {
      type: "toolCall",
      id: block.id,
      name: block.name,
      arguments: {},
    };
    partial.content.push(partialBlock);
    stream.push({ type: "toolcall_start", contentIndex, partial: cloneAssistant(partial) });
    await wait(updateDelayMs, signal);
    const delta = JSON.stringify(block.arguments ?? {});
    partialBlock.arguments = cloneJsonObject(block.arguments);
    stream.push({ type: "toolcall_delta", contentIndex, delta, partial: cloneAssistant(partial) });
    await wait(updateDelayMs, signal);
    stream.push({ type: "toolcall_end", contentIndex, toolCall: cloneToolCall(partialBlock), partial: cloneAssistant(partial) });
    await wait(updateDelayMs, signal);
  }
}

function cloneAssistant(message: AssistantMessage): AssistantMessage {
  return { ...message, content: cloneContent(message.content), usage: replayUsage(message.usage) };
}

function cloneContent(content: AssistantMessage["content"]): AssistantMessage["content"] {
  return content.map((block) => {
    if (block.type === "toolCall") return cloneToolCall(block);
    return { ...block };
  });
}

function cloneToolCall(block: ToolCall): ToolCall {
  return {
    type: "toolCall",
    id: block.id,
    name: block.name,
    arguments: cloneJsonObject(block.arguments),
  };
}

function cloneJsonObject(value: JsonObject): JsonObject {
  return structuredClone(value);
}

function replayUsage(usage: ReplayUsage = {}): Usage {
  return {
    input: usage.input ?? 0,
    output: usage.output ?? 0,
    cacheRead: usage.cacheRead ?? 0,
    cacheWrite: usage.cacheWrite ?? 0,
    totalTokens: usage.totalTokens ?? ((usage.input ?? 0) + (usage.output ?? 0)),
    ...(usage.reasoning !== undefined ? { reasoning: usage.reasoning } : {}),
    cost: {
      input: usage.cost?.input ?? 0,
      output: usage.cost?.output ?? 0,
      cacheRead: usage.cost?.cacheRead ?? 0,
      cacheWrite: usage.cost?.cacheWrite ?? 0,
      total: usage.cost?.total ?? 0,
    },
  };
}

/** Replay checks abort before the delay, so a 0 ms step still stops an aborted turn. */
/** A held turn ends on release or on abort, like a real provider stream. */
function untilReleasedOrAborted(waitForRelease: () => Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return waitForRelease();
  if (signal.aborted) return Promise.reject(new Error("aborted"));
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => reject(new Error("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    waitForRelease().then(
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error("aborted"));
  return sleepWithAbort(ms, signal);
}
