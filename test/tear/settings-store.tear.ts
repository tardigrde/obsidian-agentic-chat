import { choice, expect, g, generated, host, knownBug, test, type Choice } from "@anomaly/tear/mbt";
import { DEFAULT_SETTINGS, type AgenticChatSettings } from "../../src/settings-schema";
import { SettingsStore } from "../../src/settings-store";

/**
 * Tear trial, phase 2 (2026-12-11): SettingsStore save/notify ordering.
 *
 * The class contract (src/settings-store.ts:6-9) promises a listener "never
 * observes settings that data.json does not hold". save() enqueues
 * persist(this.current) — read at write time, not call time — and notify()
 * also reads this.current. With a gated persist, a mutation landing during
 * the gate is observed by the first save's listeners before any save has
 * persisted it. Verified by probe in the stress-test round; this model
 * test masks that exact deviation as a known bug (no issue filed, by
 * instruction — see docs/development/tear-trial.md findings).
 *
 * Run: npm run test:tear:settings (needs Bun on PATH).
 */

type Act = { op: "save"; value: string } | { op: "release" } | { op: "fail-next" };
interface Reply {
  ok: boolean;
}
interface Snap {
  persisted: string[];
  observed: string[];
}

interface App {
  store: SettingsStore;
  persisted: string[];
  observed: string[];
  releases: Array<() => void>;
  pending: Array<Promise<unknown>>;
  failNext: boolean;
}

const markerOf = (settings: AgenticChatSettings): string =>
  String((settings as { trialMarker?: unknown }).trialMarker ?? "");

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
    };
    const initial = structuredClone(DEFAULT_SETTINGS) as AgenticChatSettings;
    (initial as { trialMarker?: string }).trialMarker = "v0";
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
    if (a.op === "save") {
      const pending = app.store.update((settings) => {
        (settings as { trialMarker?: string }).trialMarker = a.value;
        return true;
      });
      pending.catch(() => undefined);
      app.pending.push(pending);
      return { ok: true };
    }
    if (a.op === "fail-next") {
      app.failNext = true;
      return { ok: true };
    }
    return drain(app).then(() => ({ ok: true }));
  },

  observe(app) {
    return { persisted: [...app.persisted], observed: [...app.observed] };
  },

  close(app) {
    for (const release of app.releases.splice(0)) release();
  },
});

interface State {
  saves: number;
}

export default test<Act, State, { settings: typeof settingsHost }>({
  id: "settings-store-notify-order",
  description: "a change listener never observes settings that no successful save has persisted",
  maxSteps: 10,
  hosts: { settings: settingsHost },

  state: () => ({ saves: 0 }),

  choices(): Choice<Act>[] {
    return [
      generated("save", g.object({ op: "save", value: g.alphanumeric() }), 3),
      choice<Act>({ op: "release" }, 2),
      choice<Act>({ op: "fail-next" }),
    ];
  },

  act(w, a) {
    if (a.op === "save") w.state.saves += 1;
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
  },
});
