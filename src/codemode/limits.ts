/** The bounds of one script run (ADR 0012: Stop always works; caps end runaway loops). */

/** The source is stored in the session as the call's arguments. */
export const MAX_SOURCE_CHARS = 20_000;
/** The summary is the card title and the step label. */
export const MAX_SUMMARY_CHARS = 200;
export const MAX_DECLARED_TOOLS = 20;
/** Web and MCP calls are slow; Stop ends a run at any time. */
export const TIMEOUT_MS = 120_000;
/** How long a worker may settle after an abort before it is terminated. */
export const TERMINATE_GRACE_MS = 1_000;
/** A trivial loop made 46k host calls in 600 ms in the spike. */
export const MAX_HOST_CALLS = 200;
/** Provider cost and rate limits; `web_search` queues per provider (ADR 0014). */
export const MAX_WEB_SEARCHES = 10;
export const MAX_FETCHES = 20;
/** A large document takes seconds to read, and the run has one clock. */
export const MAX_IMPORTS = 20;
/** The changes one script can list. 200 property changes take 2.4 s in real Obsidian. */
export const MAX_CHANGES = 200;
/** Each download can be 25 MB. */
export const MAX_DOWNLOADS = 20;
/** "Allow small script edits in this chat" covers a list up to this size. */
export const MAX_SMALL_CHANGES = 10;
/** Refused calls (over a cap, or not declared) end the run after this many: each one is a round trip on the main thread. */
export const MAX_REFUSED_CALLS = 20;
/** The result JSON the model gets. */
export const MAX_RESULT_CHARS = 20_000;
/** The engine's own cap on the result and logs. */
export const MAX_OUTPUT_BYTES = 64_000;
/** A thrown error or a failed call's reason, as the program and the result see it. */
export const MAX_ERROR_TEXT_CHARS = 2_000;
/** One message between the worker and the plugin. */
export const MAX_MESSAGE_BYTES = 1_000_000;
