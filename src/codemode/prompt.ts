import { MAX_FETCHES, MAX_HOST_CALLS, MAX_WEB_SEARCHES, TIMEOUT_MS } from "./limits";

/** Model-facing text for scripts. The pilot evals tune both texts (PLAN 6.2); keep them short. */

/** The system prompt section, sent only while `run_script` is in the tool list. */
export const SCRIPTS_PROMPT_SECTION = `Scripts: for more than three tool calls, or to count, sort, compare dates, or join sources, write one run_script program instead of many single calls. For one or two lookups, call the tools directly. Scripts only read; make changes afterwards with the normal tools. Load a deferred tool with search_tools first.`;

export const RUN_SCRIPT_DESCRIPTION = `Run a JavaScript program that calls tools; only its return value comes back.
Declare each tool it calls in \`tools\` (others fail); call \`await tools.<name>(args)\`, MCP names too.
A call returns { text, data? }; take values from data:
read { content, totalLines }; vault_inspect list { paths, folders } (no subfolders), search { paths, matches: [{ path, line, text, zone?: "frontmatter" | "code block" }] }, local_graph { inbound, outbound, unresolved, indexing? }, properties { properties }; current_time { date, weekday, iso }; web_search { results: [{ title, url, snippet }] }; fetch_url { content, nextOffset }; MCP: text, data if the server has it.
truncated, hidden or skipped data is incomplete: read on or say so.
Limits: ${MAX_HOST_CALLS} calls, ${MAX_WEB_SEARCHES} web searches, ${MAX_FETCHES} fetches, ${TIMEOUT_MS / 1000} s. A failed call throws ("PrivatePath: ..."); catch it to go on.
Cover every condition in one script. Return short JSON: the answer, plus counts and sample lines that prove it.
Example, most linked notes in Recipes/:
const found = await tools.vault_inspect({ action: "search", kind: "files", path: "Recipes", query: "*.md" });
const rows = [];
for (const path of found.data.paths) {
  const { data } = await tools.vault_inspect({ action: "local_graph", path });
  rows.push([path, data.inbound.length]);
}
rows.sort((a, b) => b[1] - a[1]);
return { top: rows.slice(0, 5), checked: rows.length, truncated: found.data.truncated };`;
