# 0019 — Scripts orchestrate read-only tools with one approval per run

- Status: Accepted as an opt-in experiment (2026-12-21); the feature decision comes at graduation
- Date: 2026-12-18
- Issue: #597
- Builds on: [0017](0017-one-permission-posture.md), [0018](0018-experimental-features-are-outside-the-contract.md)
- Changed by: [0021](0021-scripts-plan-changes-and-ask-once.md) (a script can plan vault changes; section 1 is replaced)

## Decision

With the `codemode` experiment on, the model has one more tool, `run_script`.
It sends a short JavaScript program, a summary, and the list of tools the
program calls. The program calls those tools; only its return value goes back
to the model.

1. **Read-only.** A script can call `read`, `vault_inspect`, `current_time`,
   `web_search`, `fetch_url`, and loaded MCP tools. It cannot call a tool that
   changes the vault. The model makes changes after the script, with the
   normal tools and their normal cards.
2. **One card per run.** Before the run, each declared tool goes through the
   same per-tool rows and mode as a direct call. If one of them, or the
   `run_script` row, asks, one card shows the summary, the source, and one row
   per tool with its risk. A Deny on the card stops the run before any tool
   runs. A Deny row for a declared tool rejects the script.
3. **Every call is gated.** Each call of the program passes the same
   controller gate as a model call, with the id `run_script:<call>:<n>` and the
   run grant (the tools the card approved). Private paths, a Deny row, and a
   setting that changes during the run still block the call. An inner call
   cannot ask: an `ask` becomes a denial that the program reads as an error.
4. **Bounded.** The psychoscript interpreter runs the program in one Web
   Worker per run and gives it one global, `tools`: no network, no DOM, no
   Obsidian API. Obsidian desktop gives workers Node (`require`, `process`),
   so the worker first deletes Node, the network, and storage from its own
   scope: a bug in the interpreter then does not open the computer. Stop, a
   120 s timeout, and caps on calls, searches, fetches, and output end a run.
   The worker is terminated at the end.
5. **One step record.** The step row shows the summary, the tools, the source
   (folded), and each call with its result kind. Its `details` have a version
   field, `v: 1`.

## Why

A task such as "count notes per tag" or "which projects have open tickets"
takes dozens of tool calls. Each call costs a model turn, and every raw result
fills the context. A program does the loop and returns only the answer. One
card per run keeps the approval count small without a new posture: the rows
and the mode decide, as for every tool (ADR 0017).

Writes stay out. A script that changes notes would need a diff for each
change before the run, and the owner did not want that risk in the first
version.

## Consequences

- The names (`run_script`, `codemode`, the error kinds, `details`) can change
  until graduation (ADR 0018).
- The tool and the prompt section are absent while the experiment is off; the
  request is byte-identical to a build without it.
- The experiment is opt-in: it is off until the user turns it on. On ordinary
  tasks, scripts cost more tokens and time than direct calls.
- The pilot missed its cost gate (30 % better cost or time). Tokens were
  between 22 % lower and 4 % higher than with direct calls, by suite and prompt. The owner accepted the experiment without it.
- Graduation to a normal feature needs evals that show the gain on larger
  tasks, dogfood, and a phone pass.

## Links

- `src/codemode/` (engine, worker, host calls, tool, card, prompt)
- `src/agent/decide.ts` (`runGrant`, `cannotAskReason`, `decideDeclaredTool`)
- [Scripts](../features/scripts.md)
