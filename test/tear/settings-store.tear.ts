import { choice, expect, g, generated, host, knownBug, test, type Choice } from "@anomaly/tear/mbt";
import { DEFAULT_SETTINGS, type AgenticChatSettings } from "../../src/settings-schema";
import { SettingsStore } from "../../src/settings-store";

/**
 * SettingsStore save/notify ordering.
 *
 * The class contract (src/settings-store.ts:6-9) promises a listener "never
 * observes settings that data.json does not hold". save() enqueues
 * persist(this.current) — read at write time, not call time — and notify()
 * also reads this.current. With a gated persist, a mutation landing during
 * the gate is observed by the first save's listeners before any save has
 * persisted it. Verified by probe in the stress-test round; this model
 * test masks that exact deviation as a known bug.
 *
 * Run: npm run test:tear -- settings-store.
 */

type Act = { op: "save"; value: string } | { op: "external"; value: string } | { op: "release" } | { op: "fail-next" };
interface Reply {
  ok: boolean;
}
interface Snap {
  persisted: string[];
  observed: string[];
  current: string;
  /** The last step released every gate. */
  atRest: boolean;
}

interface App {
  store: SettingsStore;
  persisted: string[];
  observed: string[];
  releases: Array<() => void>;
  pending: Array<Promise<unknown>>;
  failNext: boolean;
  atRest: boolean;
}

const markerOf = (settings: AgenticChatSettings): string =>
  String((settings as { marker?: unknown }).marker ?? "");

async function flushMicrotasks(rounds = 40): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

async function drain(app: App): Promise<void> {
  // Release one gate generation at a time and flush microtasks so the
  // writes chain can reach the next gated persist. Never await the save
  // promises directly: a later save may still be gated behind this release.
  for (let round = 0; round < 20; round++) {
    const waiting = app.releases.splice(0);
    for (const release of waiting) release();
    await flushMicrotasks(200);
    if (app.releases.length === 0) return;
  }
}

const settingsHost = host<App, Act, Reply, Snap>({
  open() {
    const app: App = {
      store: undefined as unknown as SettingsStore,
      persisted: [],
      observed: [],
      releases: [],
      pending: [],
      failNext: false,
      atRest: false,
    };
    const initial = structuredClone(DEFAULT_SETTINGS) as AgenticChatSettings;
    (initial as { marker?: string }).marker = "v0";
    app.store = new SettingsStore(initial, async (settings) => {
      if (app.failNext) {
        app.failNext = false;
        throw new Error("disk");
      }
      app.persisted.push(markerOf(settings));
      await new Promise<void>((resolve) => {
        app.releases.push(resolve);
      });
    });
    app.store.onChange((settings) => {
      app.observed.push(markerOf(settings));
    });
    return app;
  },

  act(app, a) {
    app.atRest = a.op === "release";
    if (a.op === "save") {
      const pending = app.store.update((settings) => {
        (settings as { marker?: string }).marker = a.value;
        return true;
      });
      pending.catch(() => undefined);
      app.pending.push(pending);
      return { ok: true };
    }
    if (a.op === "external") {
      // Sync or a hand edit: data.json changed outside, the plugin swaps its live object without saving.
      const next = structuredClone(DEFAULT_SETTINGS) as AgenticChatSettings;
      (next as { marker?: string }).marker = a.value;
      app.store.replace(next);
      return { ok: true };
    }
    if (a.op === "fail-next") {
      app.failNext = true;
      return { ok: true };
    }
    return drain(app).then(() => ({ ok: true }));
  },

  observe(app) {
    return { persisted: [...app.persisted], observed: [...app.observed], current: markerOf(app.store.settings), atRest: app.atRest };
  },

  close(app) {
    for (const release of app.releases.splice(0)) release();
  },
});

interface State {
  saves: number;
  /** The newest change was a save (not an outside edit), and no write has failed. */
  settledBySave: boolean;
  failed: boolean;
}

export default test<Act, State, { settings: typeof settingsHost }>({
  id: "settings-store-notify-order",
  description: "a change listener never observes settings that no successful save has persisted",
  maxSteps: 10,
  hosts: { settings: settingsHost },

  state: () => ({ saves: 0, settledBySave: false, failed: false }),

  choices(): Choice<Act>[] {
    return [
      generated("save", g.object({ op: "save", value: g.alphanumeric() }), 3),
      choice<Act>({ op: "release" }, 2),
      generated("external", g.object({ op: "external", value: g.alphanumeric() }), 1),
      choice<Act>({ op: "fail-next" }),
    ];
  },

  act(w, a) {
    if (a.op === "save") {
      w.state.saves += 1;
      w.state.settledBySave = true;
    }
    if (a.op === "external") w.state.settledBySave = false;
    if (a.op === "fail-next") w.state.failed = true;
    w.hosts.settings.send(a);
  },

  check(w) {
    const { persisted, observed } = w.snapshots.settings;
    const mismatch = observed.some((marker, i) => marker !== persisted[i]);
    if (mismatch) {
      // Listener observed a value data.json did not hold at notify time.
      knownBug("settings-notify-ahead-of-persist");
    }
    expect(observed, "notify-matches-persisted").toEqual(persisted.slice(0, observed.length));
    // At rest (every gate released), the last write holds what memory holds, unless an outside edit came last or a write failed.
    if (w.state.settledBySave && !w.state.failed && w.snapshots.settings.atRest) {
      expect(persisted.at(-1), "disk-matches-memory-at-rest").toEqual(w.snapshots.settings.current);
    }
  },
});
