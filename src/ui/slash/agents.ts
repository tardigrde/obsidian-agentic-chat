import { bindChatContext, type ChatViewBinding } from "../ownership";
import type { SlashContext } from "./context";

/** Run a skill by name: render a loaded-signal, then invoke it as a prompt. */
export async function runSkill(
  ctx: SlashContext,
  name: string | undefined,
  extra: string,
  display?: string,
): Promise<void> {
  if (!name) {
    showSkillList(ctx);
    return;
  }
  await runAsPrompt(ctx, display ?? `/skill ${name}${extra ? ` ${extra}` : ""}`, async ({ service, sessionToken, ifCurrent }) => {
    const skill = service.getSkills().find((item) => item.name.toLowerCase() === name.toLowerCase());
    // Visible success signal: /skill otherwise injects silently and the
    // transcript jumps straight to the first thought/tool step.
    if (skill) ifCurrent(() => ctx.renderInfoMessage("Skill", [[skill.name, skill.description]]));
    await service.invokeSkill(name, extra || undefined, sessionToken);
  });
}

/** Show a command as the user's message and run it as a prompt of the chat it was typed in. */
async function runAsPrompt(ctx: SlashContext, display: string, invoke: (scope: ChatViewBinding) => Promise<void>): Promise<void> {
  const service = ctx.service;
  // As a normal send does: a tab that still opens gets its session first, else the token is stale before the turn starts.
  await service.initialize();
  const scope = bindChatContext(ctx, service);
  const visible = scope.isCurrentView();
  if (visible) ctx.clearEmptyState();
  const release = visible ? ctx.renderOutgoingUserMessage(display, []) : undefined;
  try {
    await invoke(scope);
  } finally {
    // An unknown skill sends no prompt (or the call throws), so no message_end claims the bubble's slot.
    release?.();
  }
  scope.ifCurrent(() => ctx.showServiceError());
}

/** `/skill` with no argument: a clickable picker, not a static list. */
export function showSkillList(ctx: SlashContext): void {
  const skills = ctx.service.getSkills();
  ctx.clearEmptyState();
  if (skills.length === 0) {
    ctx.renderInfoMessage("Skills", [
      ["(none)", "No skills are loaded. Enable the builtins package or use “New skill…” in Settings → Advanced > Agent plugins to add one."],
    ]);
    return;
  }
  ctx.renderActionList(
    "Skills",
    "Pick a skill to run.",
    skills.map((skill) => ({
      label: skill.name,
      detail: skill.description,
      icon: "sparkles",
      onClick: () => void runSkill(ctx, skill.name, ""),
    })),
  );
}

export async function runAgent(ctx: SlashContext, name: string | undefined, task: string): Promise<void> {
  if (!name) {
    showAgentList(ctx);
    return;
  }
  await runAsPrompt(ctx, `/agent ${name}${task ? ` ${task}` : ""}`, ({ service, sessionToken }) => service.invokeAgent(name, task, sessionToken));
}

/** `/agent` with no argument: a clickable picker that prefills the composer. */
export function showAgentList(ctx: SlashContext): void {
  const subagents = ctx.service.getSubagents();
  ctx.clearEmptyState();
  if (subagents.length === 0) {
    ctx.renderInfoMessage("Subagents", [
      ["(none)", "No subagents are loaded yet. The built-in Explorer loads with the plugin; wait a moment and open /agent again."],
    ]);
    return;
  }
  ctx.renderActionList(
    "Subagents",
    "Pick a subagent, then type its task.",
    subagents.map((subagent) => ({
      label: subagent.name,
      detail: subagent.description,
      icon: "bot",
      // A draft typed before the picker opened becomes the task: picking a row must not erase it.
      onClick: () => prefillComposer(ctx, `/agent ${subagent.name} ${ctx.inputEl.value.replace(/^\s*\/agent(?=\s|$)(\s+\S*)?\s*/i, "").trim()}`.trimEnd() + " "),
    })),
  );
}

function prefillComposer(ctx: SlashContext, text: string): void {
  // setComposerValue dispatches the "input" event so autocomplete/composer
  // state stays in sync (a bare `.value =` would not).
  ctx.setComposerValue(text);
  ctx.inputEl.focus();
  ctx.inputEl.setSelectionRange(text.length, text.length);
}

/** `/init`: drive the agent to curate the vault's AGENTS.md standing-instructions file. */
export async function runInit(ctx: SlashContext, instructions = ""): Promise<void> {
  await runAsPrompt(ctx, `/init ${instructions.trim()}`.trimEnd(), ({ service, sessionToken }) => service.invokeInit(instructions, sessionToken));
}
