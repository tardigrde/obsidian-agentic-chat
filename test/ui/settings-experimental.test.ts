import { describe, expect, it } from "vitest";
import type { ExperimentDefinition } from "../../src/experiments";
import { renderItemsInto } from "../../src/settings-definition-kit";
import { DEFAULT_SETTINGS, type AgenticChatSettings } from "../../src/settings-schema";
import { EXPERIMENTAL_SECTION_TEXT, experimentalDefinitions } from "../../src/settings-tab-agent";
import type { SettingsTabHost } from "../../src/settings-tab-host";

const FIXTURE: ExperimentDefinition = {
  id: "codemode",
  label: "Scripts (run_script)",
  description: "The agent can run one script that calls several tools.",
  issue: 597,
  tools: ["run_script"],
};

function render(options: { available: boolean; stored?: boolean; experiments?: readonly ExperimentDefinition[] }) {
  const settings: AgenticChatSettings = structuredClone(DEFAULT_SETTINGS);
  if (options.stored !== undefined) settings.experiments.codemode = options.stored;
  let saves = 0;
  let redraws = 0;
  const host = { save: async () => void (saves += 1), redraw: () => void (redraws += 1) } as unknown as SettingsTabHost;
  const items = experimentalDefinitions(settings, host, options.experiments ?? [FIXTURE], () =>
    options.available ? { available: true } : { available: false, reason: "this device has no Web Worker." },
  );
  const container = document.createElement("div");
  document.body.append(container);
  renderItemsInto(container, items);
  const toggle = container.querySelector<HTMLElement>(".checkbox-container");
  return { container, items, settings, toggle, saves: () => saves, redraws: () => redraws };
}

describe("Settings → Agent → Experimental", () => {
  it("has no rows when the build has no experiment", () => {
    expect(render({ available: true, experiments: [] }).items).toEqual([]);
  });

  it("shows the warning text, the label, the description, and a link to the issue", () => {
    const { container } = render({ available: true });
    const text = container.textContent ?? "";
    expect(text).toContain(EXPERIMENTAL_SECTION_TEXT);
    expect(text).toContain("Scripts (run_script)");
    expect(text).toContain("The agent can run one script that calls several tools.");
    expect(container.querySelector("a")?.getAttribute("href")).toBe("https://github.com/tardigrde/obsidian-agentic-chat/issues/597");
  });

  it("turns the experiment on, saves, and redraws the tab", async () => {
    const { toggle, settings, saves, redraws } = render({ available: true });
    expect(toggle?.classList.contains("is-enabled")).toBe(false);
    toggle?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settings.experiments.codemode).toBe(true);
    expect(saves()).toBe(1);
    expect(redraws()).toBe(1);
  });

  it("an experiment that cannot run here has a disabled toggle and says why, and keeps the stored value", () => {
    const { container, toggle, settings } = render({ available: false, stored: true });
    expect(container.textContent).toContain("Not available on this device: this device has no Web Worker.");
    expect(toggle?.classList.contains("is-disabled")).toBe(true);
    expect(toggle?.classList.contains("is-enabled")).toBe(false);
    expect(settings.experiments.codemode).toBe(true);
  });
});
