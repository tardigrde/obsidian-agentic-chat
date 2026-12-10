import { expect, g, generated, knownBug, test, type Choice } from "@anomaly/tear/mbt";
import { sessionHost, type Act } from "./session-host";

/**
 * Trial (draft PR): two appends in one round against one session manager.
 * The fast-check property in test/unit/session/session.properties.test.ts
 * only interleaves steps sequentially, so it cannot reach this case:
 * both appends build their entry from the same leaf before either lands.
 * Run: npx tear test test/tear/session-concurrent.tear.ts --runs 100
 */

interface State {
  texts: string[];
}

export default test<Act, State, { session: typeof sessionHost }>({
  id: "session-concurrent-appends",
  description: "overlapping appends to one manager all land in the context, in some order",
  maxSteps: 8,
  concurrency: 2,
  hosts: { session: sessionHost },

  state: () => ({ texts: [] }),

  choices(): Choice<Act>[] {
    return [generated("message", g.object({ op: "message", text: g.alphanumeric() }))];
  },

  act(w, a) {
    if (a.op === "message") w.state.texts.push(a.text);
    w.hosts.session.send(a);
  },

  check(w) {
    const expected = [...w.state.texts].sort();
    const context = [...w.snapshots.session.context].sort();
    if (JSON.stringify(context) !== JSON.stringify(expected)) {
      // Overlapping appends fork the entry chain: both entries land in the
      // file under one parent, and the context keeps only the last leaf.
      // Filed as tardigrde/obsidian-agentic-chat#633; remove this mask when
      // appends are serialized and the assertions below pass unmasked.
      knownBug("concurrent-append-fork", { issue: "tardigrde/obsidian-agentic-chat#633" });
    }
    expect(context, "concurrent-context").toEqual(expected);
    expect([...w.snapshots.session.fresh].sort(), "concurrent-fresh").toEqual(expected);
  },
});
