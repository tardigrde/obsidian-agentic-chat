import { uuidv7 } from "@earendil-works/pi-ai";
import { isRecord } from "../utils/records";

/**
 * Content/summary parts for pi-ai's parser: pi-ai calls `.map` on them
 * without a guard, so a string or a single object becomes one part, a
 * non-array becomes no parts, and a record part's `text`/`content` string
 * becomes the kind pi-ai reads (some gateways omit `output_text`).
 */
function normalizeParts(parts: unknown, kind: "output_text" | "summary_text"): Array<Record<string, unknown>> {
  if (typeof parts === "string") return [{ type: kind, text: parts }];
  if (isRecord(parts)) return normalizePart(parts, kind);
  if (!Array.isArray(parts)) return [];
  return parts.flatMap((part) => normalizePart(part, kind));
}

function normalizePart(part: unknown, kind: "output_text" | "summary_text"): Array<Record<string, unknown>> {
  if (typeof part === "string") return [{ type: kind, text: part }];
  if (!isRecord(part)) return [];
  if (kind === "output_text" && part.type === "refusal") {
    return typeof part.refusal === "string" ? [part] : [];
  }
  const text = typeof part.text === "string" ? part.text : typeof part.content === "string" ? part.content : undefined;
  return text === undefined ? [] : [{ ...part, type: kind, text }];
}

/**
 * One output item, normalized for pi-ai's parser: the library throws on a
 * non-record item, on string (or object) `content`/`summary`, and on
 * decoded-object tool `arguments` (the completions converter accepts that
 * shape; so does this). Unknown items become an inert stub so `output_index`
 * alignment is kept; a missing tool item `id` is derived from its `call_id`,
 * and a missing message/reasoning `id` is synthesised (pi-ai would otherwise
 * store `{"v":1}` and replay it as a literal id).
 */
function normalizeOutputItem(item: unknown, index = 0, responseId?: string): Record<string, unknown> {
  if (!isRecord(item)) return { type: "unknown" };
  const next = { ...item };
  if (next.type === "message") next.content = normalizeParts(next.content, "output_text");
  if (next.type === "reasoning") {
    next.summary = normalizeParts(next.summary, "summary_text");
    next.content = normalizeParts(next.content, "summary_text");
  }
  if ((next.type === "message" || next.type === "reasoning") && (typeof next.id !== "string" || next.id === "")) {
    // Without a response id every turn would synthesise the same ids.
    next.id = `${next.type === "reasoning" ? "rs" : "msg"}_plugin_${responseId || uuidv7()}_${index}`;
  }
  if (next.type === "function_call") {
    if (typeof next.arguments !== "string") next.arguments = JSON.stringify(next.arguments ?? {});
    if (typeof next.id !== "string" && typeof next.call_id === "string") next.id = `fc_${next.call_id}`;
  }
  return next;
}

/**
 * A 200 body read for the Responses client: a real SSE stream (`event:` /
 * `data:` lines) passes through unchanged; one JSON answer (the normal case
 * now — the request asks `stream: false` for both formats) becomes the SSE
 * events the library reads — `response.created`, one added/done pair per
 * output item, then the terminal event for its status, carrying the whole
 * response (and its usage). A failed or error body becomes `response.failed`
 * first, so the gateway's own error text (and usage) survives; `object:
 * "response"` is not required when `output` is an array. A `queued` /
 * `in_progress` body is a problem (422): treating it as finished would save
 * an empty or cut answer as complete. Event names follow pi-ai's
 * `processResponsesStream`.
 */
export function responsesAsStream(text: string): { sse: string } | { problem: string } | undefined {
  const trimmed = text.trimStart();
  if (trimmed.startsWith("event:") || trimmed.startsWith("data:")) return undefined;
  // The body beats the header: a JSON object is one response (or an error to
  // show) even when a sloppy gateway labels it `text/event-stream`.
  if (!trimmed.startsWith("{")) return undefined;
  let body: unknown;
  try {
    body = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    return undefined;
  }
  if (!isRecord(body)) return undefined;
  const toSse = (events: Array<Record<string, unknown>>) =>
    events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join("");
  const errorMessage = isRecord(body.error) && typeof body.error.message === "string" ? body.error.message : undefined;
  const rawStatus = typeof body.status === "string" ? body.status : undefined;
  const output = Array.isArray(body.output)
    ? body.output.map((item, index) => normalizeOutputItem(item, index, typeof body.id === "string" && body.id ? body.id : undefined))
    : [];
  if (rawStatus === "failed" || (errorMessage !== undefined && body.object !== "response")) {
    return { sse: failedResponseSse(body, output, errorMessage, toSse) };
  }
  const problem = unfinishedProblem(body, rawStatus, output);
  if (problem) return { problem };
  const status = acceptedStatus(rawStatus);
  const response: Record<string, unknown> = {
    ...body,
    status,
    output,
    ...(status === "cancelled" && !isRecord(body.error) ? { error: { code: "cancelled", message: "The gateway cancelled the response." } } : {}),
  };
  let terminal = "response.completed";
  if (status === "incomplete") terminal = "response.incomplete";
  else if (status === "cancelled") terminal = "response.failed";
  const events: Array<Record<string, unknown>> = [{ type: "response.created", response }];
  (response.output as Array<Record<string, unknown>>).forEach((item, index) => {
    events.push(
      { type: "response.output_item.added", output_index: index, item },
      { type: "response.output_item.done", output_index: index, item },
    );
  });
  events.push({ type: terminal, response });
  return { sse: toSse(events) };
}

/** The `response.created` + `response.failed` SSE for a failed/error body, carrying its error and usage. */
function failedResponseSse(
  body: Record<string, unknown>,
  output: Array<Record<string, unknown>>,
  errorMessage: string | undefined,
  toSse: (events: Array<Record<string, unknown>>) => string,
): string {
  const error = isRecord(body.error) ? body.error : { code: "failed", message: errorMessage ?? "The gateway failed the response." };
  const response: Record<string, unknown> = { ...body, object: "response", status: "failed", output, error };
  return toSse([
    { type: "response.created", response },
    { type: "response.failed", response },
  ]);
}

/**
 * Why a body is not a finished answer, or undefined when it is one: still
 * queued/in progress, no output array, or an unknown status with no output
 * to show (treating those as completed would save an empty answer as done).
 */
function unfinishedProblem(
  body: Record<string, unknown>,
  rawStatus: string | undefined,
  output: Array<Record<string, unknown>>,
): string | undefined {
  if (rawStatus === "queued" || rawStatus === "in_progress") {
    return `The gateway answered before the response was finished (status ${rawStatus}).`;
  }
  if (!Array.isArray(body.output)) return "The gateway answered 200 without a response output.";
  if (!isAcceptedStatus(rawStatus) && output.length === 0) return "The gateway answered 200 without a response output.";
  return undefined;
}

function isAcceptedStatus(status: string | undefined): status is "completed" | "incomplete" | "cancelled" {
  return status === "completed" || status === "incomplete" || status === "cancelled";
}

/** The status pi-ai accepts for a finished body; unknown/missing statuses read as completed. */
function acceptedStatus(rawStatus: string | undefined): "completed" | "incomplete" | "cancelled" {
  return isAcceptedStatus(rawStatus) ? rawStatus : "completed";
}
