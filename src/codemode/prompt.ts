import { MAX_FETCHES, MAX_HOST_CALLS, MAX_WEB_SEARCHES, TIMEOUT_MS } from "./limits";

/** Model-facing text for scripts. The pilot evals tune both texts (PLAN 6.2); keep them short. */

/** The system prompt section, sent only while `run_script` is in the tool list. */
export const SCRIPTS_PROMPT_SECTION = `Scripts: for more than three tool calls, or to count, sort, compare dates, or join sources, write one run_script program instead of many single calls. For one or two lookups, call the tools directly. Scripts only read; make changes afterwards with the normal tools. Load a deferred tool with search_tools first.`;

export const RUN_SCRIPT_DESCRIPTION = `Run a JavaScript program that calls tools; only its return value comes back.
Declare each tool it calls in \`tools\` (others fail); call \`await tools.<name>(args)\`, MCP names too.
A call returns { text, data? }. text is formatted; take values from data, as in (await tools.read({ path })).data.content. data per tool:
read { content, totalLines }; vault_inspect list { paths, folders }, search { paths, matches: [{ path, line, text }] }, local_graph { inbound, outbound, indexing? }, properties { properties }; current_time { date, weekday, iso }; web_search { results: [{ title, url, snippet }] }; fetch_url { content, nextOffset }; MCP: use text; data only if the server sends structured content. No writes.
Data with truncated, hidden or skipped is incomplete: read on or say so.
Limits: ${MAX_HOST_CALLS} calls, ${MAX_WEB_SEARCHES} web searches, ${MAX_FETCHES} fetches, ${TIMEOUT_MS / 1000} s. A failed call throws ("PrivatePath: ..."); catch it to go on.
Cover every condition of the task in one script; search, then read only the matches. Return short JSON.
Example, notes per tag in Projects/:
const counts = {};
const list = await tools.vault_inspect({ action: "list", path: "Projects" });
for (const path of list.data.paths.filter((p) => p.endsWith(".md"))) {
  const note = await tools.vault_inspect({ action: "properties", path });
  for (const tag of [].concat(note.data.properties.tags ?? [])) counts[tag] = (counts[tag] ?? 0) + 1;
}
return counts;`;
