import {
  Setting,
  type SettingControl,
  type SettingDefinitionControl,
  type SettingDefinitionItem,
  type SettingDefinitionRender,
  type SettingGroup,
} from "obsidian";
import { PROXY_URL_EXAMPLE } from "./network/proxy";

/** Row builders shared by the settings tab and its section modules. */

/** A declarative row. Use render only when the control needs a side effect a plain control cannot express. */
export function row(
  name: string,
  render: (setting: Setting, group: SettingGroup) => void | (() => void),
  extra: Omit<SettingDefinitionRender, "name" | "render"> = {},
): SettingDefinitionRender {
  return { name, render, ...extra };
}

/**
 * A number field with bounds the user can see (whole numbers unless `decimals`). On commit (blur or Enter)
 * the value is clamped, saved, and written back into the field, and a short
 * note says why when the typed value changed. Obsidian's declarative number
 * control clamps only the stored value, so the field kept showing `-500`.
 */
export function boundedNumberRow(options: {
  name: string;
  desc: string;
  min: number;
  max: number;
  /** Allow fractions (money). Default: whole numbers only. */
  decimals?: boolean;
  /** What an empty field means (0 = off or auto). Without it, an empty field is refused. */
  emptyValue?: number;
  get: () => number;
  set: (value: number) => Promise<void>;
}): SettingDefinitionRender {
  const { min, max, decimals } = options;
  const fmt = (value: number): string => value.toLocaleString("en-US", { maximumFractionDigits: 6 });
  const range = `${fmt(min)} to ${fmt(max)}`;
  return row(options.name, (setting) => {
    setting.setDesc(options.desc);
    const note = setting.descEl.createDiv({ cls: "agentic-chat-settings-note" });
    setting.addText((text) => {
      text.inputEl.type = "number";
      text.inputEl.min = String(min);
      text.inputEl.max = String(max);
      text.inputEl.step = decimals ? "any" : "1";
      text.setValue(String(options.get()));
      text.inputEl.addEventListener("change", () => {
        const raw = text.getValue().trim();
        const parsed = Number(raw);
        if (raw === "" && options.emptyValue !== undefined) {
          text.setValue(String(options.emptyValue));
          note.setText("");
          void options.set(options.emptyValue);
          return;
        }
        if (raw === "" || !Number.isFinite(parsed)) {
          text.setValue(String(options.get()));
          note.setText(`Enter ${decimals ? "a number" : "a whole number"} from ${range}.`);
          return;
        }
        const next = Math.min(max, Math.max(min, decimals ? parsed : Math.round(parsed)));
        text.setValue(String(next));
        const saved = fmt(next);
        if (next === parsed) note.setText("");
        else if (parsed < min || parsed > max) note.setText(`${raw} is outside ${range}. Saved ${saved}.`);
        else note.setText(`Whole numbers only. Saved ${saved}.`);
        void options.set(next);
      });
    });
  });
}

/**
 * The HTTP proxy URL row. Credentials typed into the URL (`user:pass@`) move to
 * Obsidian secret storage on save; the description says when some are stored,
 * like the secret fields do, because the field then shows the URL without them.
 */
export function proxyUrlControlDef(
  key: string,
  desc: string,
  proxy: { proxyCredentials?: string },
  extra: Omit<SettingDefinitionControl, "name" | "desc" | "control"> = {},
): SettingDefinitionControl {
  const status = proxy.proxyCredentials?.trim()
    ? " Proxy credentials are stored with Obsidian secret storage. Enter a URL with user:pass@ to replace them, or clear the URL to forget them."
    : " Credentials in the URL (user:pass@) are moved to Obsidian secret storage.";
  return controlDef("HTTP proxy", { type: "text", key, placeholder: PROXY_URL_EXAMPLE }, `${desc}${status}`, extra);
}

export function headingRow(name: string): SettingDefinitionRender {
  return row(name, (setting) => {
    setting.setHeading();
  });
}

/** An inline text or warning block that is not a normal setting row. */
export function block(
  render: (setting: Setting) => void,
  options: { name?: string; visible?: boolean | (() => boolean) } = {},
): SettingDefinitionRender {
  return {
    name: options.name ?? "",
    searchable: false,
    visible: options.visible,
    render: (setting) => {
      setting.settingEl.empty();
      // A block is a plain container, not a row: nested dynamic rows must not
      // inherit the row padding/border of this wrapper.
      setting.settingEl.removeClass("setting-item");
      setting.settingEl.addClass("agentic-chat-settings-block");
      render(setting);
      // The CSS insets plain text like a row; a wrapper that holds real rows
      // stays flush so their own padding is not doubled.
      setting.settingEl.toggleClass(
        "agentic-chat-settings-block-wraps-rows",
        setting.settingEl.querySelector(".setting-item") !== null,
      );
    },
  };
}

export function controlDef(
  name: string,
  control: SettingControl,
  desc?: string,
  extra: Omit<SettingDefinitionControl, "name" | "desc" | "control"> = {},
): SettingDefinitionControl {
  return { name, desc, control, ...extra };
}

/**
 * Render already-built row definitions into a live container. Used by
 * dynamic lists (MCP servers) that must read the current settings on every
 * render instead of freezing the collection at tab-build time.
 */
export function renderItemsInto(containerEl: HTMLElement, items: SettingDefinitionItem[]): void {
  for (const item of items) {
    if ("type" in item) continue;
    const def = item as SettingDefinitionRender;
    const visible = typeof def.visible === "function" ? def.visible() : def.visible;
    if (visible === false) continue;
    const setting = new Setting(containerEl);
    setting.setName(def.name ?? "").setDesc(typeof def.desc === "string" ? def.desc : "");
    if (def.render) def.render(setting, {} as SettingGroup);
  }
}

export function warning(icon: string, text: string): SettingDefinitionRender {
  return block((setting) => {
    const warning = setting.settingEl.createDiv({ cls: "agentic-chat-settings-warning" });
    warning.createSpan({ cls: "agentic-chat-settings-warning-icon", text: icon });
    warning.createSpan({ text });
  });
}

/** Explain how secrets are persisted for provider and tool credentials. */
export function apiKeyWarning(): SettingDefinitionRender {
  return warning(
    "i",
    "API keys and OAuth tokens are stored with Obsidian secret storage. The vault data.json stores " +
      "only secret IDs, not the secret values.",
  );
}

export function secretInputDef(options: {
  name: string;
  desc: string;
  placeholder: string;
  hasValue: () => boolean;
  onSet: (value: string) => Promise<void>;
  onForget: () => Promise<void>;
}, redraw: () => void): SettingDefinitionRender {
  return row(options.name, (setting) => {
    const status = options.hasValue()
      ? "A value is stored with Obsidian secret storage. Enter a new value to replace it."
      : "No value is stored yet.";
    setting.setDesc(`${options.desc} ${status}`).addText((text) => {
      text.inputEl.type = "password";
      // A stored secret must not look like an empty field. The dots are a
      // placeholder only: the value never enters the input.
      text
        .setPlaceholder(options.hasValue() ? "••••••••" : options.placeholder)
        .setValue("")
        .onChange(async (value) => {
          const trimmed = value.trim();
          if (!trimmed) return;
          await options.onSet(trimmed);
        });
    });
    setting.addButton((button) =>
      button
        .setButtonText("Forget")
        .setDisabled(!options.hasValue())
        .onClick(async () => {
          button.setDisabled(true);
          await options.onForget();
          redraw();
        }),
    );
  });
}

export async function copyToClipboard(value: string): Promise<boolean> {
  const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard;
  if (!clipboard?.writeText) return false;
  try {
    await clipboard.writeText(value);
    return true;
  } catch {
    return false;
  }
}
