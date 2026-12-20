import type { Skill } from "../skills/skill-prompt";
import { buildSkillInvocation } from "../skills/skills";
import {
  buildInitInvocation,
  buildInstructionCaptureInvocation,
  buildSubagentInvocation,
  unknownAgentMessage,
} from "./agent-invocations";
import type { Subagent } from "./subagents";
import { findSubagent } from "./subagents";

export interface AgentCommandResources {
  skills: Skill[];
  subagents: Subagent[];
}

export type AgentCommandPlan =
  | { type: "prompt"; prompt: string }
  | { type: "error"; message: string };

export function resolveSkillCommand(
  resources: Pick<AgentCommandResources, "skills"> & { ignoreMatcher?: (path: string) => boolean },
  name: string,
  args?: string,
): AgentCommandPlan {
  const wanted = name.trim().toLowerCase();
  const skill = resources.skills.find(
    (item) =>
      item.name.toLowerCase() === wanted &&
      !(item.filePath && resources.ignoreMatcher?.(item.filePath)),
  );
  if (!skill) return { type: "error", message: `No skill named "${name}".` };
  return { type: "prompt", prompt: buildSkillInvocation(skill, args) };
}

export function resolveAgentCommand(
  resources: AgentCommandResources,
  name: string,
  task: string,
  /** The approval settings deny the subagent tool, so the model does not have it (#541). */
  subagentDenied = false,
): AgentCommandPlan {
  if (subagentDenied) {
    return {
      type: "error",
      message: "Subagents are denied by your approval settings. Change the subagent row under Settings > Agent > Approval gates.",
    };
  }
  const trimmedName = name.trim();
  const hasSubagent = trimmedName ? findSubagent(resources.subagents, trimmedName) !== undefined : false;
  if (!hasSubagent) {
    return { type: "error", message: unknownAgentMessage(trimmedName || name, resources.subagents, resources.skills) };
  }
  const trimmed = task.trim();
  if (!trimmed) {
    return { type: "error", message: `Give the "${trimmedName}" subagent a task, e.g. /agent ${trimmedName} <task>.` };
  }
  return { type: "prompt", prompt: buildSubagentInvocation(trimmedName, trimmed) };
}

export function resolveInitCommand(instructions?: string): AgentCommandPlan {
  return { type: "prompt", prompt: buildInitInvocation(instructions) };
}

export function resolveInstructionCommand(instruction: string): AgentCommandPlan {
  const trimmed = instruction.trim();
  if (!trimmed) return { type: "error", message: "Add instruction text after #." };
  return { type: "prompt", prompt: buildInstructionCaptureInvocation(trimmed) };
}
