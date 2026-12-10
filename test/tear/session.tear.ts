import { assert, choice, expect, g, generated, test, type Choice } from "@anomaly/tear/mbt";
import { BUG_DROP_SIDE, sessionHost, type Act, type Reply } from "./session-host";

/**
 * Trial (draft PR): the session-manager sequence property from
 * test/unit/session/session.properties.test.ts, re-expressed as a tear
 * model test so failures shrink to a short step list with a replay token.
 * Run: npm run test:tear
 * Planted-bug proof: npm run test:tear -- --plant-bug (must fail, renamed
 * assertion "side-count"), then replay the printed token.
 */

interface State {
  texts: string[];
  hasSummary: boolean;
  compactions: number;
  sideCount: number;
}

export default test<Act, State, { session: typeof sessionHost }>({
  id: "session-manager",
  description: "any mix of appends, rewrites, compactions, crashes and a second instance keeps side entries and the transcript",
  maxSteps: 12,
  bug: BUG_DROP_SIDE,
  hosts: { session: sessionHost },

  state: () => ({ texts: [], hasSummary: false, compactions: 0, sideCount: 0 }),

  choices(): Choice<Act>[] {
    return [
      generated("message", g.object({ op: "message", text: g.alphanumeric() }), 3),
      generated("second", g.object({ op: "second-instance", text: g.alphanumeric() })),
      choice<Act>({ op: "side", kind: "file_checkpoint" }),
      choice<Act>({ op: "side", kind: "diagnostics" }),
      choice<Act>({ op: "side", kind: "future_entry" }),
      choice<Act>({ op: "rewrite", keep: 1 }),
      choice<Act>({ op: "rewrite", keep: 3 }),
      choice<Act>({ op: "compact", keep: 1 }),
      choice<Act>({ op: "crash", keep: 2 }),
      choice<Act>({ op: "reload" }),
    ];
  },

  act(w, a) {
    switch (a.op) {
      case "message":
      case "second-instance":
        w.state.texts.push(a.text);
        break;
      case "side":
        w.state.sideCount += 1;
        break;
      case "rewrite":
        w.state.texts = a.keep === 0 ? [] : w.state.texts.slice(-a.keep);
        break;
      case "compact":
        if (w.state.texts.length > 0) {
          const k = a.keep % w.state.texts.length;
          w.state.compactions += 1;
          w.state.hasSummary = true;
          w.state.texts = w.state.texts.slice(k);
        }
        break;
      case "crash":
      case "reload":
        break;
    }
    w.hosts.session.send(a);
  },

  reply(w, sent, reply) {
    if (sent.action.op === "crash") {
      assert((reply as Reply | undefined)?.crashed === true, "crash-rejected", "a rewrite whose temp write fails must reject");
    }
  },

  check(w) {
    const expected = [...(w.state.hasSummary ? ["<summary>"] : []), ...w.state.texts];
    expect(w.snapshots.session.sideTypes.length, "side-count").toEqual(w.state.sideCount);
    expect(w.snapshots.session.sideIdsUnique, "side-ids-unique").toEqual(true);
    expect(w.snapshots.session.context, "context").toEqual(expected);
    expect(w.snapshots.session.fresh, "fresh-context").toEqual(expected);
  },
});
