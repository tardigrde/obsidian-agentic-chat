import { Menu, Platform, setIcon, type App } from "obsidian";
import { autoCanCheck } from "../agent/auto-check";
import { AUTO_MODEL_ID } from "../agent/auto-mode";
import { MODES, validateModeTransition, type AgentMode } from "../agent/modes";
import { AUTO_MODE_CONFIRMED } from "../experiments";
import { isExperimentOn } from "../experiments-availability";
import type { AgenticChatHost } from "../plugin-host";
import { confirmWithOption } from "./confirm-modal";
import { showErrorNotice, showNotice } from "./notifications";
import { confirmYoloSwitch, resolveModeToggle } from "./yolo-mode";
import { errorMessage } from "../utils/errors";

const TWO_MODES_TITLE =
  "Safe: ask before every edit and action. YOLO: run without asking (for trusted vaults). A per-tool Ask or Deny, an MCP server Deny, and recursive folder delete, still apply.";
const THREE_MODES_TITLE =
  "Safe: ask before every edit and action. Auto: skip the card when a check is sure that you asked for the change. YOLO: run without asking (for trusted vaults).";
const MODE_ORDER: readonly AgentMode[] = ["safe", "auto", "yolo"];

export interface ModeControlElements {
  toggle: HTMLElement;
  icon?: HTMLElement;
  label?: HTMLElement;
}

/** Paint the composer's mode control: a Safe/YOLO switch, or a button with a menu while the Auto experiment is on. */
export function syncModeControl(elements: ModeControlElements, plugin: AgenticChatHost, busy: boolean): void {
  const { toggle, icon, label } = elements;
  const mode = plugin.mode;
  const withAuto = isExperimentOn(plugin.settings, "auto-mode");
  toggle.toggleClass("is-active", mode === "yolo");
  toggle.toggleClass("is-auto", mode === "auto");
  toggle.toggleClass("is-disabled", busy);
  toggle.setAttr("role", withAuto ? "button" : "switch");
  toggle.setAttr("aria-haspopup", withAuto ? "menu" : null);
  toggle.setAttr("aria-checked", withAuto ? null : String(mode === "yolo"));
  toggle.setAttr("aria-label", `Permission mode: ${MODES[mode].label}`);
  toggle.setAttr("title", withAuto ? THREE_MODES_TITLE : TWO_MODES_TITLE);
  // Phones hide the label, so the icon itself must carry the mode.
  if (icon) setIcon(icon, MODES[mode].icon);
  label?.setText(MODES[mode].label);
}

export interface ModeSwitchOptions {
  app: App;
  plugin: AgenticChatHost;
  /** The profile of the chat in view: Auto needs one on OpenRouter. */
  profileId: string;
  busy: boolean;
  anchor: HTMLElement;
  apply: (mode: AgentMode) => void;
}

/** The user pressed the mode control. */
export async function switchMode(options: ModeSwitchOptions): Promise<void> {
  const { app, plugin, busy, apply } = options;
  if (isExperimentOn(plugin.settings, "auto-mode")) {
    const blocked = validateModeTransition(busy);
    if (blocked) showNotice(blocked);
    else openModeMenu(options);
    return;
  }
  const target = await resolveModeToggle({
    app,
    mode: plugin.mode === "yolo" ? "yolo" : "safe",
    busy,
    confirmYolo: plugin.settings.approval.confirmYolo !== false,
    saveConfirmYolo: () => saveYoloConfirmed(plugin),
  });
  if (target) apply(target);
}

function openModeMenu(options: ModeSwitchOptions): void {
  const { plugin, anchor, apply } = options;
  const autoWorks = autoCanCheck(plugin.settings, options.profileId);
  const menu = new Menu();
  // Desktop keeps the in-page menu. On a phone, Obsidian 1.16 closes the sidebar for
  // an in-page menu, so the chat would be gone; its own menu keeps it open.
  if (!Platform.isMobile) menu.setUseNativeMenu(false);
  for (const mode of MODE_ORDER) {
    const disabled = mode === "auto" && !autoWorks;
    menu.addItem((item) =>
      item
        .setTitle(disabled ? "Auto (needs an OpenRouter model in this chat)" : MODES[mode].label)
        .setIcon(MODES[mode].icon)
        .setChecked(plugin.mode === mode)
        .setDisabled(disabled)
        .onClick(() => {
          if (mode === plugin.mode) return;
          void confirmSwitch(options, mode).then((confirmed) => {
            if (confirmed) apply(mode);
          });
        }),
    );
  }
  const box = anchor.getBoundingClientRect();
  menu.showAtPosition({ x: box.left, y: box.top }, anchor.ownerDocument);
}

async function confirmSwitch({ app, plugin }: ModeSwitchOptions, mode: AgentMode): Promise<boolean> {
  if (mode === "safe") return true;
  if (mode === "yolo") return plugin.settings.approval.confirmYolo === false || confirmYoloSwitch(app, () => saveYoloConfirmed(plugin));
  if (plugin.settings.experiments[AUTO_MODE_CONFIRMED]) return true;
  const { confirmed, checked } = await confirmWithOption(app, {
    title: "Switch to Auto?",
    message:
      "Before a card, Auto asks a small model whether you asked for the change. If it is sure, the change runs with no card. It can be wrong. " +
      `Each check sends this to ${AUTO_MODEL_ID} on OpenRouter, with zero data retention:`,
    points: [
      "your messages in this chat (including answers to questions and deny reasons), and the replies you answered",
      "the change that waits, with its full text, and the text it removes from a note that the agent wrote in this chat",
      "recent steps: tool names, vault file paths, and arguments",
      "text from web pages and web searches",
    ],
    footer: "It does not get the text of notes the agent read, or results of MCP tools. The chat returns to Safe when Obsidian restarts.",
    confirmText: "Switch to Auto",
    checkboxLabel: "Don't ask again",
  });
  if (confirmed && checked) {
    await saveChoice(plugin, (settings) => {
      settings.experiments[AUTO_MODE_CONFIRMED] = true;
    }).catch((error: unknown) => showErrorNotice(`Could not save the Auto confirmation choice: ${errorMessage(error)}`));
  }
  return confirmed;
}

function saveYoloConfirmed(plugin: AgenticChatHost): Promise<void> {
  return saveChoice(plugin, (settings) => {
    settings.approval.confirmYolo = false;
  });
}

async function saveChoice(plugin: AgenticChatHost, change: Parameters<AgenticChatHost["settingsStore"]["update"]>[0]): Promise<void> {
  await plugin.settingsStore.update(change);
}
