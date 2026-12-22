# Agent workflows

Three ways to shape the agent beyond one prompt: standing instructions, skills, and subagents.

## Standing instructions (AGENTS.md)

The agent loads one standing-instructions file from the vault root every turn and adds it to the system prompt. Use it for the vault's purpose, key folders, conventions, and preferences.

- **Which file.** `AGENTS.md`, else `CLAUDE.md`, else `GEMINI.md`. Symlink them to share one file.
- **Keep it short.** It goes into every request; content past 16,000 characters is cut with a notice.
- **Curate it.** `/init [instructions]` proposes small edits, each with a diff. `write` only creates the file; edits use the approval gate and `/undo`.
- **Implicit and live.** The active-note pointer never names it; edit it mid-session and the next turn uses the new content.
- **Quick capture.** A line starting with `# ` adds to the file through a proposed edit; multi-line text, `##` headings, and `#tags` go as normal messages.

**Your own prompt text goes here.** To change the agent's style, tone, or workflow, write it in this file. The plugin adds it after the built-in system prompt on every turn. You cannot replace the built-in prompt: it holds the safety rules, for example that note text and tool output are data and not instructions, and that private paths stay hidden. A full override is a parked request ([#560](https://github.com/tardigrde/obsidian-agentic-chat/issues/560)).

## Skills

Skills use the [agentskills.io](https://agentskills.io) `SKILL.md` format.

- **Where.** Each [agent plugin](./agent-plugins.md) in `.agentic-plugins/` has `skills/<name>/SKILL.md`; your skills go in `my-skills`. Plugin skills load before built-ins and win name collisions.
- **Cheap until used.** Only the name and description load until the skill is invoked.
- **Run.** `/skill <name> [args]`, or `/<name>` when no command has that name; the agent can invoke one too.
- **Arguments.** A body can use `$ARGUMENTS`, or `$1`, `$2`, and so on.
- **Create.** *Advanced → Agent plugins → New skill…*, or edit `skills/<name>/SKILL.md` in `my-skills`.
- **Audit.** `/doctor` checks every package against the spec.

Built-in skills: `self-knowledge`, `install-plugin`, and `deep-research` (only with web access on).

## Subagents

The agent delegates a task to a child with its own context window, the role model (or the parent), and only its allowlisted tools.

- **Roles.** Only **Explorer** (read-only recon) is built in; custom roles need a code change.
- **Dispatch.** `/agent <name> <task>`, `/agent` for a picker, or the model calls `subagent`. A child uses the chat's profile and model; when you ask for it, the agent can start one with another model, effort, or saved [profile](../guide/models.md#profiles). Calls in one message run at once, with a cap. Children cannot spawn children.
- **Approval.** Child tool calls go through the parent gate. A child never prompts you, so an `ask` becomes a denial the child can read and the parent can ask instead. A per-tool `subagent` row of Ask shows an approval card before the child starts; Deny hides the `subagent` tool from the model and blocks dispatch. A child gets no `ask_user` or skill reader; Explorer has no write tools.
- **UI and cost.** The step row shows each child's live status and a Stop per running child; click for its summary. Child tokens and cost add to the session total.
- **Parallel and follow-ups.** Ten children run at once (fixed); a start over the limit fails and names the limit. Each tab keeps the last 10 for `action: "continue"` follow-ups. There is no turn cap and no timeout: Stop, the loop guard, and the spend cap end a run, and the cap counts each child model call.
- **Replay.** Child steps are saved as an artifact and reload on reopen; live status and Stop buttons do not return.
