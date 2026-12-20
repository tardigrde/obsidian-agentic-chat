import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ClassifiedError } from "./error-classifier";

export class StreamTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`The model stream timed out after ${Math.round(timeoutMs / 1000)} s.`);
    this.name = "StreamTimeoutError";
  }
}

/**
 * One attempt's idle timeout, aborting its own signal but keeping the caller's
 * signal identity. Each `bounded` wait (one stream event) gets the full
 * timeout, so an answer that keeps streaming is never cut (SON-1).
 */
export function createAttemptTimer(timeoutMs: number | undefined, signal?: AbortSignal) {
  const controller = new AbortController();
  let timer: number | undefined;
  let generation = 0;
  const onCallerAbort = (): void => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    signal.addEventListener("abort", onCallerAbort, { once: true });
  }
  const clearTimer = (): void => {
    if (timer !== undefined) {
      window.clearTimeout(timer);
      timer = undefined;
    }
  };
  return {
    signal: controller.signal,
    bounded<T>(promise: PromiseLike<T>): Promise<T> {
      if (timeoutMs === undefined) return Promise.resolve(promise);
      const current = ++generation;
      clearTimer();
      let rejectTimeout: (error: StreamTimeoutError) => void = () => {};
      const timeout = new Promise<never>((_, reject) => {
        rejectTimeout = reject;
        timer = window.setTimeout(() => {
          if (current !== generation) return;
          timer = undefined;
          controller.abort();
          rejectTimeout(new StreamTimeoutError(timeoutMs));
        }, timeoutMs);
      });
      void timeout.catch(() => undefined);
      return Promise.race([promise, timeout]).then(
        (value) => {
          if (current === generation) clearTimer();
          return value;
        },
        (error: unknown) => {
          if (current === generation) clearTimer();
          throw error;
        },
      );
    },
    clear(): void {
      generation += 1;
      clearTimer();
      signal?.removeEventListener("abort", onCallerAbort);
    },
  };
}

/** A timeout before headers is retried; one after headers ends with a visible error. */
export function classifyStreamTimeout(error: StreamTimeoutError, afterHeaders: boolean): ClassifiedError {
  return afterHeaders
    ? { class: "permanent", retryable: false, message: error.message }
    : { class: "transient", retryable: true, message: error.message };
}

/** A normal stop with no text and no tool call is not a usable answer (A04-M19). */
export function hasUsableContent(message: AssistantMessage): boolean {
  if (!Array.isArray(message.content) || message.content.length === 0) return false;
  return message.content.some((block) => {
    if (!block || typeof block !== "object") return false;
    const typed = block as { type?: string; text?: unknown };
    if (typed.type === "toolCall") return true;
    return typed.type === "text" && typeof typed.text === "string" && typed.text.trim().length > 0;
  });
}

/**
 * A request timeout is not a user Stop: the SDK reports its own timeout as an
 * aborted connection error, so a timeout with a live caller signal is transient.
 */
export function timeoutAbortAsTransient(classified: ClassifiedError, signal?: AbortSignal): ClassifiedError {
  if (classified.class !== "aborted" || signal?.aborted) return classified;
  if (!/timed out|timeout|connection/i.test(classified.message)) return classified;
  let message = classified.message;
  let end = message.length;
  while (end > 0 && isSpace(message[end - 1] ?? "")) end -= 1;
  if (end > 0 && message[end - 1] === ".") end -= 1;
  if (message.slice(Math.max(0, end - 7), end).toLowerCase() === "aborted") end -= 7;
  while (end > 0 && (message[end - 1] === ":" || isSpace(message[end - 1] ?? ""))) end -= 1;
  message = message.slice(0, end);
  end = message.length;
  while (end > 0 && (message[end - 1] === "." || message[end - 1] === ":" || isSpace(message[end - 1] ?? ""))) end -= 1;
  message = `${message.slice(0, end).trim()}.`;
  return { ...classified, class: "transient", retryable: true, message };
}

function isSpace(char: string): boolean {
  return char === " " || char === "\t" || char === "\n" || char === "\r";
}
