import { choice, expect, g, generated, host, test, type Choice } from "@anomaly/tear/mbt";
import { McpOAuthObsidianCallbackBridge } from "../../src/mcp/oauth";
import type { McpOAuthCallback, McpOAuthCallbackReceiver } from "../../src/mcp/oauth";

/**
 * The Obsidian-protocol OAuth callback bridge with two sign-ins at once.
 *
 * A browser callback must reach the one receiver that waits for its state,
 * once. A callback for another state, for a closed receiver or for a receiver
 * that already got its answer is refused and changes nothing. Whatever the
 * order of create, wait, callback and close, the bridge's answer and each
 * wait's result must equal a plain model of those rules. A receiver is
 * single-use, as in authenticateMcpServer: one wait, never after close.
 * Run: npm run test:tear -- oauth-callback. --plant-bug accepts a callback
 * with an unknown state.
 */

type Act =
  | { op: "create"; i: 0 | 1; bound: boolean }
  | { op: "wait"; i: 0 | 1 }
  | { op: "callback"; state: "S0" | "S1" | "S9"; code: string }
  | { op: "close"; i: 0 | 1 };

interface Slot {
  receiver: McpOAuthCallbackReceiver;
  waited: boolean;
  closed: boolean;
  settled: Array<{ ok: boolean; callback?: McpOAuthCallback }>;
}

interface Snap {
  answers: boolean[];
  slots: Array<{ exists: boolean; delivered: Array<string | null> }>;
}

interface App {
  bridge: McpOAuthObsidianCallbackBridge;
  slots: Array<Slot | null>;
  answers: boolean[];
}

const BUG_WRONG_STATE_ACCEPTED = "wrong-state-accepted";
const stateOf = (i: number): string => `S${i}`;
const flush = async (rounds = 4): Promise<void> => {
  for (let k = 0; k < rounds; k++) await Promise.resolve();
};

const oauthHost = host({
  async open(): Promise<App> {
    return { bridge: new McpOAuthObsidianCallbackBridge(), slots: [null, null], answers: [] };
  },

  async act(app: App, a: Act, ctx) {
    switch (a.op) {
      case "create": {
        if (app.slots[a.i]) return;
        const receiver = app.bridge.createReceiver(a.bound ? stateOf(a.i) : undefined);
        app.slots[a.i] = { receiver, waited: false, closed: false, settled: [] };
        return;
      }
      case "wait": {
        const slot = app.slots[a.i];
        if (!slot || slot.waited || slot.closed) return;
        slot.waited = true;
        // A long timeout: the model ends every wait by a callback, so no timer fires.
        slot.receiver.waitForCallback(stateOf(a.i), 600_000).then(
          (callback) => slot.settled.push({ ok: true, callback }),
          () => slot.settled.push({ ok: false }),
        );
        await flush();
        return;
      }
      case "callback": {
        // Planted: a callback with an unknown state is taken for the state of the first open receiver.
        const open = app.slots.findIndex((slot) => slot !== null && !slot.closed);
        const state = ctx.bug === BUG_WRONG_STATE_ACCEPTED && a.state === "S9" && open >= 0 ? stateOf(open) : a.state;
        app.answers.push(app.bridge.handleProtocolCallback({ state, code: a.code }));
        await flush();
        return;
      }
      case "close": {
        const slot = app.slots[a.i];
        if (slot) slot.closed = true;
        await slot?.receiver.close();
        await flush();
        return;
      }
    }
  },

  async observe(app: App): Promise<Snap> {
    await flush();
    return {
      answers: [...app.answers],
      slots: app.slots.map((slot) => ({
        exists: slot !== null,
        delivered: (slot?.settled ?? []).map((entry) => (entry.ok ? (entry.callback?.code ?? "") : null)),
      })),
    };
  },
});

interface Model {
  exists: boolean;
  /** Bound to its state: created with one, or wait was called. */
  bound: boolean;
  closed: boolean;
  delivered: boolean;
  waited: boolean;
  /** A callback arrived before any wait. */
  stored: string | null;
  waiting: boolean;
  expectedDelivered: Array<string | null>;
}

interface State {
  slots: [Model, Model];
  /** What the bridge must answer for each callback, in order. */
  answers: boolean[];
}

const fresh = (): Model => ({ exists: false, bound: false, closed: false, delivered: false, waited: false, stored: null, waiting: false, expectedDelivered: [] });

export default test<Act, State, { oauth: typeof oauthHost }>({
  id: "oauth-callback-bridge",
  description: "a callback reaches only the open receiver bound to its state, once; waits resolve with exactly that callback",
  maxSteps: 12,
  bug: BUG_WRONG_STATE_ACCEPTED,
  hosts: { oauth: oauthHost },

  state: () => ({ slots: [fresh(), fresh()], answers: [] }),

  choices(): Choice<Act>[] {
    return [
      choice<Act>({ op: "create", i: 0, bound: true }),
      choice<Act>({ op: "create", i: 0, bound: false }),
      choice<Act>({ op: "create", i: 1, bound: true }),
      choice<Act>({ op: "create", i: 1, bound: false }),
      choice<Act>({ op: "wait", i: 0 }, 2),
      choice<Act>({ op: "wait", i: 1 }, 2),
      generated("callback-s0", g.object({ op: "callback", state: "S0", code: g.alphanumeric({ minLen: 1, maxLen: 4 }) }), 3),
      generated("callback-s1", g.object({ op: "callback", state: "S1", code: g.alphanumeric({ minLen: 1, maxLen: 4 }) }), 3),
      generated("callback-s9", g.object({ op: "callback", state: "S9", code: g.alphanumeric({ minLen: 1, maxLen: 4 }) })),
      choice<Act>({ op: "close", i: 0 }),
      choice<Act>({ op: "close", i: 1 }),
    ];
  },

  act(w, a) {
    const slots = w.state.slots;
    if (a.op === "create" && !slots[a.i].exists) {
      slots[a.i] = { ...fresh(), exists: true, bound: a.bound };
    } else if (a.op === "wait" && slots[a.i].exists && !slots[a.i].closed && !slots[a.i].waited) {
      const m = slots[a.i];
      m.waited = true;
      // wait() binds the receiver unless it is already closed or delivered.
      if (!m.closed && !m.delivered) m.bound = true;
      // A callback stored before the wait is delivered at once.
      if (m.stored !== null && m.bound && !m.closed) {
        m.expectedDelivered.push(m.stored);
        m.delivered = true;
        m.stored = null;
      } else {
        m.waiting = true;
      }
    } else if (a.op === "callback") {
      const target = slots.find((m) => m.exists && !m.closed && !m.delivered && m.bound && a.state === stateOf(slots.indexOf(m)));
      w.state.answers.push(target !== undefined);
      if (target) {
        if (target.waiting) {
          target.expectedDelivered.push(a.code);
          target.delivered = true;
          target.waiting = false;
        } else {
          target.stored = a.code;
        }
      }
    } else if (a.op === "close" && slots[a.i].exists) {
      slots[a.i].closed = true;
      slots[a.i].waiting = false;
    }
    w.hosts.oauth.send(a);
  },

  check(w) {
    const snap = w.snapshots.oauth;
    // The bridge answers true exactly when some receiver took the callback.
    expect([...snap.answers], "bridge-answers").toEqual([...w.state.answers]);
    w.state.slots.forEach((m, i) => {
      expect([...snap.slots[i].delivered], `delivered-${i}`).toEqual([...m.expectedDelivered]);
    });
  },
});
