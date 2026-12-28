/**
 * What a fuzz run starts with: states a short random walk rarely builds up by
 * itself. Every run has a long, a compacted, and a short saved conversation;
 * the seed picks the one that opens, whether the tab strip is full, and whether
 * the window is a phone's.
 */

/** An entry of a type the plugin does not know. It must stay while its file does. */
export const KEPT_TYPE = "x_fuzz_keep";

export type StartName = "long" | "compacted" | "short";
export type StartSession = { file: string; name: StartName; text: string };

const NAMES: readonly StartName[] = ["short", "long", "compacted"];
const EXCHANGES: Record<StartName, number> = { long: 24, compacted: 6, short: 1 };

/** The window of a phone run: Obsidian's own emulation of its phone layout, not a real phone. */
export const PHONE = { width: 390, height: 844 };

export function startState(seed: number): { open: StartName; fullTabs: boolean; phone: boolean } {
  const n = Math.abs(Math.trunc(seed));
  return { open: NAMES[n % NAMES.length], fullTabs: n % 3 === 2, phone: n % 4 === 3 };
}

const ANSWERS = [
  "Here is a short answer.",
  "| Note | Words |\n|---|---|\n| [[Welcome]] | 12 |",
  "```ts\nconst value = 'a very long line of code '.repeat(20);\n```",
  "- one\n- two\n- three",
];

function session(name: StartName, cwd: string, minute: number): StartSession {
  const at = `2026-01-01T00:0${minute}:00`;
  const timestamp = `${at}.000Z`;
  const entries: Record<string, unknown>[] = [{ type: "session", version: 1, id: `start-${name}`, timestamp, cwd }];
  let parent: string | null = null;
  const add = (id: string, entry: Record<string, unknown>): string => {
    entries.push({ ...entry, id: `${name}-${id}`, parentId: parent, timestamp });
    parent = `${name}-${id}`;
    return parent;
  };
  add("model", { type: "model_change", provider: "openai-compatible", modelId: "fake-model" });
  const firstKept: string[] = [];
  for (let turn = 0; turn < EXCHANGES[name]; turn += 1) {
    const user = add(`user-${turn}`, {
      type: "message",
      message: { role: "user", content: [{ type: "text", text: `${name} question ${turn + 1}` }], timestamp: 1 },
    });
    if (turn === EXCHANGES[name] - 2) firstKept.push(user);
    add(`assistant-${turn}`, {
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "text", text: `${name} answer ${turn + 1}. ${ANSWERS[turn % ANSWERS.length]}` }],
        provider: "openai-compatible",
        model: "fake-model",
        timestamp: 1,
      },
    });
    if (turn === 0) add("kept", { type: KEPT_TYPE, data: { note: "from a newer version" } });
  }
  if (name === "compacted") {
    const summary = "Earlier conversation was summarized to save context:\n\n<conversation-summary>\nThe user asked about the vault.\n</conversation-summary>";
    add("compaction", {
      type: "compaction",
      summary: { role: "user", content: [{ type: "text", text: summary }], timestamp: 1 },
      firstKeptEntryId: firstKept[0],
    });
  }
  add("info", { type: "session_info", name: `Start ${name}` });
  return {
    file: `${at.replaceAll(":", "-")}-000Z_start-${name}.jsonl`,
    name,
    text: `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
  };
}

/** The saved conversations, in writing order: the last one written is the newest, so it opens. */
export function startSessions(cwd: string, open: StartName): StartSession[] {
  const order = [...NAMES.filter((name) => name !== open), open];
  return order.map((name, index) => session(name, cwd, index));
}

/** The kept entries that a conversation lost although its file is still there. */
export function lostKept(files: ReadonlyArray<{ file: string; text: string }>, seeded: readonly StartSession[]): string[] {
  return seeded.flatMap((session) => {
    const now = files.find((candidate) => candidate.file === session.file);
    // By its type: a rewind gives a carried entry a new id and keeps the rest.
    if (!now || now.text.includes(`"type":"${KEPT_TYPE}"`)) return [];
    return [`data from a newer version is gone from the saved conversation "${session.name}"`];
  });
}
