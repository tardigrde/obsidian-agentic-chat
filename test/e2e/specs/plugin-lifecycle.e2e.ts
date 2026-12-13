import { browser, expect } from "@wdio/globals";
import { describe, it } from "mocha";

const PLUGIN_ID = "agentic-chat";
const PACKAGE = "lifecycle-skill";

interface LifecycleReport {
  installedRoot: string;
  folderOnDisk: boolean;
  enabled: boolean | undefined;
  listedAfterInstall: boolean;
  removed: boolean;
  folderAfterRemove: boolean;
  /** `null` is "no entry": an absent key does not survive the trip out of the app. */
  enabledAfterRemove: boolean | null;
  sourceAfterRemove: string | null;
  listedAfterRemove: boolean;
}

/**
 * Install, reload, and remove one package through the real service in the real
 * vault (the unit tests use a fake one): the folder lands on disk, settings
 * record it, a reload lists it, and removal deletes the folder and its settings.
 */
describe("agentic-chat plugin package lifecycle", () => {
  it("installs a package, lists it after a reload, and removes it with its settings", async () => {
    const report = await browser.executeObsidian(async ({ app }, pluginId, name) => {
      const plugin = (app as unknown as {
        plugins: {
          plugins: Record<
            string,
            {
              settings: { plugins: { enabled: Record<string, boolean>; sources: Record<string, string> } };
              pluginService: {
                installFromTree(tree: Map<string, Uint8Array>, label: string): Promise<{ name: string; rootPath?: string }>;
                reload(): Promise<Array<{ name: string; rootPath: string; builtin?: boolean }>>;
                removePackage(name: string, rootPath: string): Promise<boolean>;
              };
            }
          >;
        };
      }).plugins.plugins[pluginId];
      const service = plugin.pluginService;
      const skill = `---\nname: ${name}\ndescription: Lifecycle check\n---\nBody`;
      await service.installFromTree(new Map([[`skills/${name}/SKILL.md`, new TextEncoder().encode(skill)]]), "e2e lifecycle");
      const listed = await service.reload();
      const entry = listed.find((candidate) => candidate.name === name);
      const root = entry?.rootPath ?? "";
      const adapter = app.vault.adapter;
      const folderOnDisk = root !== "" && (await adapter.exists(root));
      const enabled = plugin.settings.plugins.enabled[name];
      const removed = root !== "" && (await service.removePackage(name, root));
      const after = await service.reload();
      return {
        installedRoot: root,
        folderOnDisk,
        enabled,
        listedAfterInstall: entry !== undefined,
        removed,
        folderAfterRemove: root !== "" && (await adapter.exists(root)),
        enabledAfterRemove: plugin.settings.plugins.enabled[name] ?? null,
        sourceAfterRemove: plugin.settings.plugins.sources[name] ?? null,
        listedAfterRemove: after.some((candidate) => candidate.name === name),
      } satisfies LifecycleReport;
    }, PLUGIN_ID, PACKAGE);

    expect(report.listedAfterInstall).toBe(true);
    expect(report.installedRoot).not.toBe("");
    expect(report.folderOnDisk).toBe(true);
    expect(report.enabled).toBe(true);
    expect(report.removed).toBe(true);
    expect(report.folderAfterRemove).toBe(false);
    expect(report.enabledAfterRemove).toBeNull();
    expect(report.sourceAfterRemove).toBeNull();
    expect(report.listedAfterRemove).toBe(false);
  });
});
