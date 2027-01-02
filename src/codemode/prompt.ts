import { MAX_FETCHES, MAX_HOST_CALLS, MAX_WEB_SEARCHES, TIMEOUT_MS } from "./limits";

/** Model-facing text for scripts. The pilot evals tune both texts (PLAN 6.2); keep them short. */

/** The system prompt section, sent only while `run_script` is in the tool list. */
export const SCRIPTS_PROMPT_SECTION = `Scripts: run_script (JavaScript) is your calculator, data and bulk-change tool. Use it, not your head, for:
- math on more than 5 numbers, dates, statistics, random picks
- parse, filter, count, sort, group, dedupe, join, compare: notes, tables, CSV, JSON, pasted text
- more than 3 calls of read, vault_inspect, web_search, fetch_url, MCP tools (search_tools first)
- the same kind of change in 3 or more notes: one script, one card
Let the script read the data; first read one note at most, for its format. 1-2 lookups or changes: call tools directly.`;

/** The same section for a subagent, which has no MCP tools and changes nothing. */
export const CHILD_SCRIPTS_PROMPT_SECTION = `Scripts: run_script (JavaScript, read-only) is your calculator and data tool. Use it, not your head, for:
- math on more than 5 numbers, dates, statistics
- parse, filter, count, sort, group, dedupe, join, compare: notes, tables, CSV, JSON
- more than 3 calls of your other tools
Let the script read the data; first read one note at most, for its format. 1-2 lookups: call tools directly.`;

const RESULTS = `A call returns { text, data? } (text has headers and is cut); take values from data:
read { content, totalLines, tags? (Obsidian's, no #) }
vault_inspect list { paths, folders } (not recursive); search { paths, matches: [{ path, line, text, zone? }] }; local_graph { inbound, outbound, unresolved, indexing? }; properties { properties } (frontmatter, parsed)`;
const WEB_RESULTS = "web_search { results: [{ title, url, snippet }] }; fetch_url { content, nextOffset }";
const ARTIFACT_RESULTS = "artifact read { content, nextOffset }, search { matches: [{ offset, snippet }] }";

const RULES = `truncated, hidden, skipped, indexing = incomplete: read on or say so.
No imports, network, Intl, or memory between runs. Dates: use UTC.
Limits: ${MAX_HOST_CALLS} calls, ${MAX_WEB_SEARCHES} web searches, ${MAX_FETCHES} fetches, ${TIMEOUT_MS / 1000} s. A failed call throws ("PrivatePath: ..."): catch to go on.
One script for the whole task. Never paste tool output or path lists into it. Return short JSON: the answer, plus counts and samples that prove it.`;

const EXAMPLE = `Example:
const { paths, truncated } = await tools.vault_inspect({ action: "search", kind: "files", path: "Recipes", query: "*.md" });
const vegan = [];
for (const path of paths) {
  const { properties } = await tools.vault_inspect({ action: "properties", path });
  if (properties.vegan) vegan.push(path);
}`;

export const RUN_SCRIPT_DESCRIPTION = `Run one JavaScript program: calculate, process text and tables, loop over tools, change many notes. Only its return value comes back.
Declare each tool it calls in \`tools\` (others fail); call \`await tools.<name>(args)\`, MCP names too.
${RESULTS}
current_time { date, weekday, iso }; ${WEB_RESULTS}; MCP: text, data if sent
import_document { artifactId }; ${ARTIFACT_RESULTS}
write, edit, set_properties, rename, delete (a file), download_file: their usual arguments. These and MCP change tools only plan; all runs after the script. Reads show the old state. Per note: one content change, plus one rename.
${RULES}
${EXAMPLE}
for (const path of vegan) await tools.rename({ path, newPath: path.replace("Recipes/", "Vegan/") });
return { moved: vegan.length, checked: paths.length, truncated };`;

/** The same for a subagent: only the tools it can have, and no changes. */
export const CHILD_RUN_SCRIPT_DESCRIPTION = `Run one JavaScript program: calculate, process text and tables, loop over your other tools. It changes nothing. Only its return value comes back.
Declare each tool it calls in \`tools\` (others fail); call \`await tools.<name>(args)\`.
${RESULTS}
${WEB_RESULTS}
${ARTIFACT_RESULTS}
${RULES}
${EXAMPLE}
return { vegan, checked: paths.length, truncated };`;
