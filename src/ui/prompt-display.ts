import { stripContextPreamble } from "../agent/prompt-context";

/** What the user sees for a sent prompt on replay: slash commands keep their short command line (A02-M25). */
export function promptDisplayText(text: string): string {
  const stripped = stripContextPreamble(text);
  // The last closing tag is the real one: the skill body can show `</skill>` as text.
  const skill = /^<skill name="([^"]+)"[\s\S]*\n<\/skill>([\s\S]*)$/.exec(stripped) ?? /^<skill name="([^"]+)"/.exec(stripped);
  if (skill) {
    const tail = (skill[2] ?? "").trim();
    const tailPart = tail ? ` ${tail}` : "";
    return `/skill ${skill[1]}${tailPart}`;
  }
  const agent = /^Use the subagent tool to delegate this task to the "([^"]+)" subagent: ([\s\S]*)$/.exec(stripped);
  if (agent) return `/agent ${agent[1]} ${agent[2].trim()}`;
  if (stripped.startsWith("Curate this vault's standing-instructions file for the agentic-chat agent.")) {
    const extra = /<instructions>\n([\s\S]*?)\n<\/instructions>/.exec(stripped)?.[1]?.trim();
    return extra ? `/init ${extra}` : "/init";
  }
  if (stripped.startsWith("Persist this user-provided standing instruction for future agentic-chat turns.")) {
    const instruction = /<instruction>\n([\s\S]*?)\n<\/instruction>/.exec(stripped)?.[1]?.trim();
    if (instruction) return `# ${instruction}`;
  }
  return stripped;
}
