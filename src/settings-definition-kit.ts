import {
  Setting,
  type ButtonComponent,
  type SettingControl,
  type SettingDefinitionControl,
  type SettingDefinitionItem,
  type SettingDefinitionRender,
  type SettingGroup,
  type TextAreaComponent,
  type TextComponent,
} from "obsidian";
import type { Validation } from "./settings-validation";
import { PROXY_URL_EXAMPLE } from "./network/proxy";
import { settingsField } from "./settings-schema";
import type { FieldContext, FieldSpec } from "./settings-spec";

/** Row builders shared by the settings tab and its section modules. */

/** The schema field behind a row key. A row for an unknown key is a programming error. */
function schemaField(key: string): FieldSpec {
  const field = settingsField(key);
  if (!field) throw new Error(`Agentic chat: no settings field for ${key}`);
  return field;
}

/**
 * A declarative control built from the settings schema (settings-spec.ts):
 * the dropdown options are the field's values, the number bounds its range.
 * `labels` names the options; a value without a label shows as itself.
 */
export function fieldControl(
  key: string,
  options: { labels?: Readonly<Record<string, string>>; placeholder?: string; slider?: true } = {},
): SettingControl {
  const field = schemaField(key);
  switch (field.kind) {
    case "bool":
      return { type: "toggle", key };
    case "enum":
      return { type: "dropdown", key, options: Object.fromEntries(field.values.map((value) => [value, options.labels?.[value] ?? value])) };
    case "number":
      return options.slider
        ? { type: "slider", key, min: field.min, max: field.max, step: field.integer ? 1 : 0.01 }
        : { type: "number", key, min: field.min, max: field.max };
    case "text":
      return { type: "text", key, placeholder: options.placeholder };
    default:
      throw new Error(`Agentic chat: ${key} is not a settings-tab control`);
  }
}

/** The settings-tab check of a text field, or "always valid" when it has none. The context is read at check time. */
function fieldValidate(key: string, context: () => FieldContext): (raw: string) => Validation {
  const field = schemaField(key);
  if (field.kind === "text" && field.validate) {
    const validate = field.validate;
    return (raw) => validate(raw.trim(), context());
  }
  return () => ({ ok: true });
}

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
      let pending: number | undefined;
      const apply = (rewrite: boolean): void => {
        window.clearTimeout(pending);
        const raw = text.getValue().trim();
        const parsed = Number(raw);
        if (raw === "" && options.emptyValue !== undefined) {
          if (rewrite) text.setValue(String(options.emptyValue));
          note.setText("");
          void options.set(options.emptyValue);
          return;
        }
        if (raw === "" || !Number.isFinite(parsed)) {
          if (rewrite) text.setValue(String(options.get()));
          note.setText(`Enter ${decimals ? "a number" : "a whole number"} from ${range}.`);
          return;
        }
        const next = Math.min(max, Math.max(min, decimals ? parsed : Math.round(parsed)));
        if (rewrite) text.setValue(String(next));
        const saved = fmt(next);
        if (next === parsed) note.setText("");
        else if (parsed < min || parsed > max) note.setText(`${raw} is outside ${range}. Saved ${saved}.`);
        else note.setText(`Whole numbers only. Saved ${saved}.`);
        void options.set(next);
      };
      // Input saves too, so closing the settings without a blur keeps the value (CH-140-4).
      // A field where empty turns a limit off waits for the typing to end: a half-typed
      // number is a real, stricter limit that could stop a running turn. The timer still
      // runs after the settings close.
      text.inputEl.addEventListener("input", () => {
        if (options.emptyValue === undefined) return apply(false);
        window.clearTimeout(pending);
        pending = window.setTimeout(() => apply(false), 1000);
      });
      text.inputEl.addEventListener("change", () => apply(true));
    });
  });
}

/** A bounded number row for a schema field: range and whole-number rule from the schema, writes through the gate. */
export function fieldNumberRow(
  host: ControlHost,
  key: string,
  options: { name: string; desc: string; emptyValue?: number },
): SettingDefinitionRender {
  const field = schemaField(key);
  if (field.kind !== "number") throw new Error(`Agentic chat: ${key} is not a number field`);
  return boundedNumberRow({
    ...options,
    min: field.min,
    max: field.max,
    decimals: field.integer ? undefined : true,
    get: () => {
      const value = host.getControlValue(key);
      return typeof value === "number" ? value : field.default;
    },
    set: (value) => host.setControlValue(key, value),
  });
}

/**
 * A text (or multi-line) field that checks every keystroke. A valid value is
 * saved at once; an invalid one is NOT saved, the field keeps what was typed,
 * and a note under it says why. The last valid value stays stored. On blur the
 * field is rewritten to the canonical form when the value is valid.
 * Why per keystroke: a typo must be named before the user has typed a lot.
 */
export function validatedTextRow(options: {
  name: string;
  desc: string;
  placeholder?: string;
  multiline?: boolean;
  /** Visible lines of a multiline field. */
  rows?: number;
  cls?: string;
  get: () => string;
  validate: (raw: string) => Validation;
  /** Store a valid value. `canonical` is the cleaned form to show after blur. */
  set: (raw: string) => Promise<void>;
  canonical?: (raw: string) => string;
  disabled?: boolean;
  /** `change` (blur or Enter): for a value whose save redraws the tab, so typing keeps focus. */
  commitOn?: "input" | "change";
  extra?: Omit<SettingDefinitionRender, "name" | "render">;
}): SettingDefinitionRender {
  const saveOnInput = options.commitOn !== "change";
  return row(options.name, (setting) => {
    if (options.multiline) (setting as { settingEl?: HTMLElement }).settingEl?.addClass("agentic-chat-setting-multiline");
    setting.setDesc(options.desc);
    const note = setting.descEl.createDiv({ cls: "agentic-chat-settings-note" });
    const wire = (text: TextComponent | TextAreaComponent): void => {
      // Code-like values must not be capitalized or autocorrected by a phone keyboard (A12-M26).
      text.inputEl.setAttribute("autocapitalize", "off");
      text.inputEl.setAttribute("autocorrect", "off");
      text.inputEl.setAttribute("spellcheck", "false");
      if (options.placeholder) text.setPlaceholder(options.placeholder);
      if (options.cls) text.inputEl.addClass(options.cls);
      if (options.rows && "rows" in text.inputEl) text.inputEl.rows = options.rows;
      text.setDisabled(Boolean(options.disabled));
      text.setValue(options.get());
      const check = (commit: boolean): void => {
        const raw = text.getValue();
        const result = options.validate(raw);
        if (!result.ok) {
          note.setText(result.message);
          text.inputEl.setAttribute("aria-invalid", "true");
          return;
        }
        note.setText("");
        text.inputEl.removeAttribute("aria-invalid");
        if (commit && options.canonical) text.setValue(options.canonical(raw));
        if (commit || saveOnInput) void options.set(commit && options.canonical ? options.canonical(raw) : raw);
      };
      text.inputEl.addEventListener("input", () => check(false));
      text.inputEl.addEventListener("change", () => check(true));
    };
    if (options.multiline) setting.addTextArea(wire);
    else setting.addText(wire);
  }, options.extra);
}

/** What a settings row needs to read and write a declarative control key. */
export interface ControlHost {
  getControlValue(key: string): unknown;
  setControlValue(key: string, value: unknown): Promise<void>;
}

/**
 * A validated text row bound to a control key (the same read and write path as
 * a declarative control). The check is the schema field's own.
 */
export function validatedControlRow(
  host: ControlHost,
  options: Omit<Parameters<typeof validatedTextRow>[0], "get" | "set" | "validate"> & { key: string; context?: () => FieldContext },
): SettingDefinitionRender {
  const { key, context, ...rest } = options;
  return validatedTextRow({
    ...rest,
    validate: fieldValidate(key, context ?? (() => ({}))),
    get: () => {
      const value = host.getControlValue(key);
      return typeof value === "string" ? value : "";
    },
    set: (raw) => host.setControlValue(key, raw.trim()),
  });
}

/**
 * The HTTP proxy URL row. Credentials typed into the URL (`user:pass@`) move to
 * Obsidian secret storage on save; the description says when some are stored,
 * like the secret fields do, because the field then shows the URL without them.
 */
export function proxyUrlControlDef(
  host: ControlHost,
  key: string,
  desc: string,
  proxy: { proxyCredentials?: string },
  extra: Omit<SettingDefinitionRender, "name" | "render"> = {},
): SettingDefinitionRender {
  const status = proxy.proxyCredentials?.trim()
    ? " Proxy credentials are stored with Obsidian secret storage. Enter a URL with user:pass@ to replace them; a new server or an empty URL forgets them."
    : " Credentials in the URL (user:pass@) are moved to Obsidian secret storage.";
  return validatedControlRow(host, {
    name: "HTTP proxy",
    key,
    desc: `${desc}${status}`,
    placeholder: PROXY_URL_EXAMPLE,
    // Saving moves credentials and redraws the tab, so save on blur or Enter.
    commitOn: "change",
    extra,
  });
}

/**
 * The note for a URL row whose `user:pass@` moves to secret storage: the field
 * then shows the URL without it, so say when some are stored (RW-13).
 */
export function urlCredentialsNote(stored: string | undefined): string {
  return stored?.trim()
    ? " Credentials (user:pass@) for this server are stored with Obsidian secret storage. A URL with user:pass@ replaces them; a new server or an empty URL forgets them."
    : " Credentials in the URL (user:pass@) are moved to Obsidian secret storage.";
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
  /** Called on blur or Enter after a value was set: for a field whose status redraws the tab (A11-M17). */
  onCommit?: () => void;
}, redraw: () => void): SettingDefinitionRender {
  const STORED = "A value is stored with Obsidian secret storage. Enter a new value to replace it.";
  const EMPTY = "No value is stored yet.";
  return row(options.name, (setting) => {
    let textRef: TextComponent | undefined;
    let forgetButton: ButtonComponent | undefined;
    const syncStoredState = (): void => {
      const stored = options.hasValue();
      setting.setDesc(`${options.desc} ${stored ? STORED : EMPTY}`);
      textRef?.setPlaceholder(stored ? "••••••••" : options.placeholder);
      forgetButton?.setDisabled(!stored);
    };
    setting.setDesc(`${options.desc} ${options.hasValue() ? STORED : EMPTY}`).addText((text) => {
      textRef = text;
      text.inputEl.type = "password";
      // A stored secret must not look like an empty field. The dots are a
      // placeholder only: the value never enters the input.
      text
        .setPlaceholder(options.hasValue() ? "••••••••" : options.placeholder)
        .setValue("")
        .onChange(async (value) => {
          const trimmed = value.trim();
          if (!trimmed) return;
          // Marked before the save: a blur during the save still commits, after it ends.
          const current = ++version;
          set = true;
          saving = options.onSet(trimmed);
          await saving;
          if (current === version) syncStoredState();
        });
      // Each keystroke saves, so closing the settings keeps the value; a redraw
      // per keystroke would drop the focus, so it waits for blur or Enter.
      let set = false;
      let version = 0;
      let saving: Promise<void> = Promise.resolve();
      text.inputEl.addEventListener("change", () => {
        if (!set) return;
        set = false;
        const committing = version;
        // Only the latest save commits, and only if the user has not retyped since (PR746-N3).
        void saving.then(() => {
          if (version === committing && !set) options.onCommit?.();
        }, () => undefined);
      });
    });
    setting.addButton((button) => {
      forgetButton = button;
      return button
        .setButtonText("Forget")
        .setDisabled(!options.hasValue())
        .onClick(async () => {
          button.setDisabled(true);
          await options.onForget();
          redraw();
        });
    });
  });
}

/** Save on each change; commit on blur only after the latest save succeeded and nothing changed since. */
export function guardedFieldCommit(options: {
  save: (value: string) => Promise<void>;
  onCommit: () => void;
}): { onChange: (value: string) => Promise<void>; onBlur: () => void } {
  let version = 0;
  let dirty = false;
  let saving: Promise<void> = Promise.resolve();
  return {
    async onChange(value: string): Promise<void> {
      version += 1;
      dirty = true;
      saving = options.save(value);
      await saving;
    },
    onBlur(): void {
      if (!dirty) return;
      dirty = false;
      const committing = version;
      void saving.then(() => {
        if (version === committing && !dirty) options.onCommit();
      }, () => undefined);
    },
  };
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

/** One click, one run: the button stays off until the work ends. */
export async function whileDisabled(button: ButtonComponent, work: () => Promise<void>): Promise<void> {
  button.setDisabled(true);
  try {
    await work();
  } finally {
    button.setDisabled(false);
  }
}
