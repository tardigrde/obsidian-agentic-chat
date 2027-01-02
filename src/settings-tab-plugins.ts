import { ButtonComponent, TFile, TFolder, ToggleComponent, type SettingDefinitionItem, type SettingDefinitionRender } from "obsidian";
import type { LoadedPlugin } from "./plugins/loader";
import { block, headingRow, renderItemsInto, row } from "./settings-definition-kit";
import type { AgenticChatSettings } from "./settings-schema";
import { validatePluginsFolder } from "./settings-validation";
import { FolderSuggestModal } from "./ui/folder-suggest";
import { InstallPluginModal, noticeInstallResult } from "./ui/install-plugin-modal";
import { confirmWithModal } from "./ui/confirm-modal";
import { NewSkillModal } from "./ui/new-skill-modal";
import type { SettingsTabHost } from "./settings-tab-host";
import { builtinSkills } from "./skills/builtin-skills";
import { showErrorNotice, showNotice } from "./ui/notifications";
import { openDialog } from "./ui/open-dialogs";

export function pluginDefinitions(settings: AgenticChatSettings, host: SettingsTabHost): SettingDefinitionItem[] {
  const items: SettingDefinitionItem[] = [
    block((setting) => {
      setting.settingEl.createDiv({ cls: "setting-item-description" }).createSpan({
        text:
          "Plugins are packages in the vault that contribute skills and MCP servers. They follow the " +
          "Agent Plugins 1.0.0 specification and are the single source of truth for skills and MCP. " +
          "The builtins package holds the skills that ship with the plugin. " +
          "Skill precedence: plugin skills win over built-ins of the same name. " +
          "The my-skills package is your personal collection space for hand-curated custom skills.",
      });
    }),
    row("Import", (setting) => {
      setting
        .setClass("agentic-chat-plugins-import")
        .addButton((button) =>
          button
            .setButtonText("Install plugin…")
            .setCta()
            .onClick(() => openInstallModal(host)),
        )
        .addButton((button) =>
          button.setButtonText("New skill…").onClick(() => {
            openDialog(host.plugin, new NewSkillModal(host.app, host.plugin.pluginService, (result) => {
              noticeInstallResult(result);
              host.invalidatePluginLoad();
              void host.save().then(() => host.redraw());
            }));
          }),
        );
    }),
    row("Plugins folder", (setting) => {
      setting
        .setDesc("Vault folder scanned for agent plugin packages (plugin.json + skills/ + mcp.json).")
        .addText((text) => {
          const note = setting.descEl.createDiv({ cls: "agentic-chat-settings-note" });
          text.setPlaceholder("(none)").setValue(settings.plugins.folder);
          // Saving redraws the tab, so save on blur or Enter; the note shows while typing.
          const check = (save: boolean): void => {
            const result = validatePluginsFolder(text.getValue());
            note.setText(result.ok ? "" : result.message);
            if (result.ok && save) void setPluginsFolder(text.getValue().trim(), host);
          };
          text.inputEl.addEventListener("input", () => check(false));
          text.inputEl.addEventListener("change", () => check(true));
          text.inputEl.addClass("agentic-chat-folder-input");
        })
        .addButton((button) =>
          button.setButtonText("Browse").onClick(() => {
            openDialog(host.plugin, new FolderSuggestModal(host.app, (folder) => {
              const path = folder.path === "/" ? "" : folder.path;
              const result = validatePluginsFolder(path);
              if (!result.ok) {
                showErrorNotice(result.message);
                return;
              }
              void setPluginsFolder(path, host);
            }));
          }),
        );
    }),
  ];
  items.push(...pluginListDefinitions(settings, host));
  return items;
}

export async function setPluginsFolder(value: string, host: SettingsTabHost): Promise<void> {
  host.plugin.pluginService.invalidate();
  host.invalidatePluginLoad();
  // The schema check (settings-spec.ts) refuses a folder outside the vault; the write redraws the tab.
  await host.setControlValue("plugins.folder", value);
}

export function pluginListDefinitions(settings: AgenticChatSettings, host: SettingsTabHost): SettingDefinitionItem[] {
  host.ensurePluginsLoaded();
  return [
    block(
      (setting) => {
        // Read the loaded packages at render time so a package installed or
        // deleted while the settings tab was closed is reflected on open.
        const plugins = host.plugin.pluginService.getLoaded();
        const deleted = host.externallyDeletedPlugins();
        if (plugins.length === 0 && deleted.length === 0) {
          setting.settingEl.createDiv({
            cls: "setting-item-description",
            text:
              "No agent plugins found. Use “Install plugin…” to bring one in from GitHub or an archive " +
              "(Claude/Copilot/VS Code packages are converted automatically), or “New skill…” to scaffold your own.",
          });
          return;
        }

        const items: SettingDefinitionItem[] = [];
        if (plugins.length > 0) {
          items.push(headingRow("Installed plugins"));
          for (const plugin of plugins) {
            items.push(pluginRowDefinition(settings, plugin, host));
          }
        }
        if (deleted.length > 0) {
          items.push(
            headingRow("Deleted on disk"),
            block((row) => {
              row.settingEl.createDiv({
                cls: "setting-item-description",
                text: "These plugins were deleted outside Obsidian. Settings were cleaned; dismiss this notice when ready.",
              });
            }),
          );
          for (const plugin of deleted) {
            items.push(deletedPluginRowDefinition(settings, plugin, host));
          }
          items.push(
            row("", (row) => {
              row.addButton((button) =>
                button.setButtonText("Dismiss").onClick(() => {
                  host.setExternallyDeletedPlugins([]);
                  host.redraw();
                }),
              );
            }),
          );
        }
        renderItemsInto(setting.settingEl, items);
      },
      { name: "Installed plugins", visible: true },
    ),
  ];
}

export function pluginRowDefinition(
  settings: AgenticChatSettings,
  plugin: LoadedPlugin,
  host: SettingsTabHost,
): SettingDefinitionRender {
  return row(plugin.name, (setting) => {
    setting.settingEl.empty();
    setting.settingEl.addClass("agentic-chat-plugin-row");
    setting.settingEl.setAttribute("data-ac-plugin", plugin.name);

    const main = setting.settingEl.createDiv({ cls: "agentic-chat-plugin-main" });
    main.createDiv({ cls: "agentic-chat-plugin-name", text: plugin.name });

    const status = plugin.enabled ? plugin.auditStatus : "disabled";
    // The builtins row carries every built-in skill; count only those offered under the current web setting (#580 N3).
    const skillCount = plugin.builtin ? builtinSkills(settings.web.enabled).length : plugin.skills.length;
    const typeCounts =
      `${skillCount} skill${skillCount === 1 ? "" : "s"}, ` +
      `${plugin.mcpServers.length} MCP server${plugin.mcpServers.length === 1 ? "" : "s"}`;
    const meta = main.createDiv({ cls: "agentic-chat-plugin-meta" });
    meta.createSpan({ text: `${plugin.builtin ? "Ships with the plugin" : plugin.rootPath} — ${status}, ${typeCounts}` });
    const extra: string[] = [];
    if (plugin.version) extra.push(`v${plugin.version}`);
    if (plugin.manifestProblem) extra.push(plugin.manifestProblem);
    if (plugin.reports.length > 0) extra.push(plugin.reports.map((report) => report.message).join("; "));
    const source = settings.plugins.sources?.[plugin.name];
    if (source) extra.push(`Source: ${source}`);
    if (extra.length > 0) {
      const tail = meta.createSpan({ cls: "agentic-chat-plugin-meta-extra" });
      tail.createSpan({ text: ` — ${extra.join(" · ")}` });
    }

    const controls = setting.settingEl.createDiv({ cls: "agentic-chat-plugin-controls" });
    new ToggleComponent(controls)
      .setValue(plugin.enabled)
      .setTooltip(`Enable ${plugin.name}`)
      .onChange(async (value) => {
        const enabled = { ...settings.plugins.enabled };
        enabled[plugin.name] = value;
        settings.plugins.enabled = enabled;
        host.plugin.pluginService.invalidate();
        host.invalidatePluginLoad();
        await host.save();
        host.redraw();
      });
    // The builtins row is served from code: no folder to open or remove.
    if (plugin.builtin) return;
    new ButtonComponent(controls)
      .setButtonText("Open folder")
      .onClick(() => void openInVault(host, plugin.rootPath));
    new ButtonComponent(controls)
      .setButtonText("Remove")
      .setDestructive()
      .onClick(async () => {
        const confirmed = await confirmWithModal(host.app, {
          title: `Remove ${plugin.name}?`,
          message: "This deletes its folder from the vault.",
          confirmText: "Remove",
          cancelText: "Cancel",
          destructive: true,
        });
        if (!confirmed) return;
        const existed = await host.plugin.pluginService.removePackage(plugin.name, plugin.rootPath);
        if (existed) showNotice(`Removed agent plugin "${plugin.name}".`);
        else showNotice(`Agent plugin "${plugin.name}" was already deleted on disk — settings cleaned.`);
        host.invalidatePluginLoad();
        await host.save();
        host.redraw();
      });
  });
}

export function deletedPluginRowDefinition(
  settings: AgenticChatSettings,
  plugin: LoadedPlugin,
  host: SettingsTabHost,
): SettingDefinitionRender {
  return row(plugin.name, (setting) => {
    setting.settingEl.empty();
    setting.settingEl.addClass("agentic-chat-plugin-row", "agentic-chat-plugin-deleted");
    const main = setting.settingEl.createDiv({ cls: "agentic-chat-plugin-main" });
    main.createDiv({ cls: "agentic-chat-plugin-name", text: plugin.name });
    const meta = main.createDiv({ cls: "agentic-chat-plugin-meta" });
    meta.createSpan({ text: `${plugin.rootPath} — deleted on disk` });
    const source = settings.plugins.sources?.[plugin.name];
    if (source) {
      const tail = meta.createSpan({ cls: "agentic-chat-plugin-meta-extra" });
      tail.createSpan({ text: ` — Source: ${source}` });
    }
    const controls = setting.settingEl.createDiv({ cls: "agentic-chat-plugin-controls" });
    new ButtonComponent(controls)
      .setButtonText("Dismiss")
      .onClick(async () => {
        // Guard the TOCTOU: if the folder was recreated since the transient was shown, don't delete it.
        let shouldRemove: boolean;
        try {
          shouldRemove = !(await host.app.vault.adapter.exists(plugin.rootPath));
        } catch {
          shouldRemove = false;
        }
        if (shouldRemove) await host.plugin.pluginService.removePackage(plugin.name, plugin.rootPath);
        host.setExternallyDeletedPlugins(
          host.externallyDeletedPlugins().filter((entry) => entry.rootPath !== plugin.rootPath),
        );
        host.redraw();
      });
  });
}

export function openInstallModal(host: SettingsTabHost): void {
  openDialog(host.plugin, new InstallPluginModal(host.app, host.plugin.pluginService, (result) => {
    noticeInstallResult(result);
    host.invalidatePluginLoad();
    void host.save().then(() => host.redraw());
  }));
}

/** Obsidian opens a path with the system app; say so when it cannot. */
function openOutsideTree(vault: { open?: (path: string) => Promise<void> }, path: string): void {
  const fail = (): void => {
    showErrorNotice(`Agentic Chat: could not open ${path}. Open it in your file manager.`);
  };
  if (!vault.open) {
    fail();
    return;
  }
  void Promise.resolve(vault.open(`/${path}`)).catch(fail);
}

export async function openInVault(host: SettingsTabHost, path: string): Promise<void> {
  const entry = host.app.vault.getAbstractFileByPath(path);
  const vault = host.app.vault as unknown as { open?: (path: string) => Promise<void> };
  if (!entry) {
    // The vault tree can lag behind the adapter for dot-folder packages (A11-M37).
    const exists = await host.app.vault.adapter.exists(path).catch(() => false);
    if (exists) {
      openOutsideTree(vault, path);
      return;
    }
    showErrorNotice(`Agentic Chat: ${path} no longer exists.`);
    return;
  }
  if (entry instanceof TFolder) {
    // WorkspaceLeaf.openFile only accepts files; folders get revealed in
    // the File Explorer view when one exists.
    const fileExplorer = host.app.workspace.getLeavesOfType("file-explorer")[0];
    const view = fileExplorer?.view as { revealInFolder?: (folder: TFolder) => void } | undefined;
    if (fileExplorer && view?.revealInFolder) {
      void host.app.workspace.revealLeaf(fileExplorer);
      view.revealInFolder(entry);
      return;
    }
    openOutsideTree(vault, path);
    return;
  }
  if (!(entry instanceof TFile)) return;
  const fileExplorer = host.app.workspace.getLeavesOfType("file-explorer")[0];
  if (fileExplorer) {
    void fileExplorer.openFile(entry);
    return;
  }
  openOutsideTree(vault, path);
}
