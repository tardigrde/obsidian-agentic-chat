// Reads the settings schema (settings-spec.ts). One rule per field kind for
// defaults, the on-load heal, and the settings-tab write gate. Pure.

import {
  type FieldContext,
  type FieldSpec,
  type NumberField,
  type SettingsGroupSpec,
  type TextField,
  isFieldSpec,
} from "./settings-spec";
import { defineOwnValue } from "./utils/records";

type Json = Record<string, unknown>;

function isPlainRecord(value: unknown): value is Json {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Visit every field with its dotted path parts, in table order. */
export function forEachField(spec: SettingsGroupSpec, visit: (path: readonly string[], field: FieldSpec) => void, prefix: readonly string[] = []): void {
  for (const [key, node] of Object.entries(spec)) {
    const path = [...prefix, key];
    if (isFieldSpec(node)) visit(path, node);
    else forEachField(node, visit, path);
  }
}

/** The field at a dotted key, or undefined for a group or an unknown key. */
export function fieldAt(spec: SettingsGroupSpec, key: string): FieldSpec | undefined {
  let node: FieldSpec | SettingsGroupSpec = spec;
  for (const part of key.split(".")) {
    if (isFieldSpec(node) || !Object.prototype.hasOwnProperty.call(node, part)) return undefined;
    node = node[part];
  }
  return isFieldSpec(node) ? node : undefined;
}

function fieldDefault(field: FieldSpec): unknown {
  switch (field.kind) {
    case "secret":
      return "";
    case "map":
      return field.default();
    case "fixed":
      return field.value;
    default:
      return field.default;
  }
}

/** A fresh default settings object. */
export function defaultsFrom(spec: SettingsGroupSpec): Json {
  const out: Json = {};
  for (const [key, node] of Object.entries(spec)) out[key] = isFieldSpec(node) ? fieldDefault(node) : defaultsFrom(node);
  return out;
}

function clampNumber(field: NumberField, value: number): number {
  const whole = field.integer ? Math.round(value) : value;
  return Math.min(field.max, Math.max(field.min, whole));
}

/**
 * Heal one stored value. A wrong type, an unknown enum value, or a value a
 * text check refuses heals to the default, except a text field marked
 * `onInvalid: "keep"` (its default would widen access). A number outside its
 * range is clamped, so a corrupt spend cap stays a cap.
 */
export function healField(field: FieldSpec, raw: unknown, stored: Readonly<Json>): unknown {
  switch (field.kind) {
    case "fixed":
      return field.value;
    case "secret":
      return "";
    case "secretId":
      return typeof raw === "string" && raw.trim() ? raw.trim() : field.default;
    case "bool":
      return typeof raw === "boolean" ? raw : field.default;
    case "enum": {
      const value = field.fromStored ? field.fromStored(raw, stored) : raw;
      return typeof value === "string" && field.values.includes(value) ? value : field.default;
    }
    case "number":
      if (typeof raw === "number" && Number.isFinite(raw)) return clampNumber(field, raw);
      return raw === undefined ? field.default : (field.corrupt ?? field.default);
    case "text": {
      const text = storedText(field, raw);
      if (text === undefined) return field.default;
      if (text === UNREADABLE_TEXT) return text;
      if (field.emptyMeansDefault && !text.trim()) return field.default;
      if (field.onInvalid && field.validate && !field.validate(text, {}).ok) return field.onInvalid === "keep" ? text : field.default;
      // Without its own normalizer a text value is trimmed, as the write gate trims it.
      return field.normalize ? field.normalize(text) : text.trim();
    }
    case "map":
      return field.heal(raw);
  }
}

/**
 * Heal a stored group against its spec. Keys this build does not know are
 * kept, so a downgrade followed by a save loses nothing. Retired keys are
 * removed before this runs.
 */
export function healGroup(spec: SettingsGroupSpec, stored: unknown, root: Readonly<Json>): Json {
  const source = isPlainRecord(stored) ? stored : {};
  const out: Json = {};
  for (const [key, node] of Object.entries(spec)) {
    out[key] = isFieldSpec(node) ? healField(node, source[key], root) : healGroup(node, source[key], root);
  }
  for (const [key, value] of Object.entries(source)) {
    if (!Object.prototype.hasOwnProperty.call(spec, key)) defineOwnValue(out, key, value);
  }
  return out;
}

/**
 * The one write gate for a settings-tab value. A value the field refuses keeps
 * `current`: a wrong type, an unknown enum value, a non-finite number, or text
 * the check refuses. Numbers are rounded (whole-number fields) and clamped;
 * text is trimmed. Secrets, ids, maps, and fixed values are not written here.
 */
export function normalizeWrite(field: FieldSpec, value: unknown, current: unknown, context: FieldContext = {}): unknown {
  switch (field.kind) {
    case "bool":
      return typeof value === "boolean" ? value : current;
    case "enum":
      return typeof value === "string" && field.values.includes(value) ? value : current;
    case "number":
      return typeof value === "number" && Number.isFinite(value) ? clampNumber(field, value) : current;
    case "text": {
      if (typeof value !== "string") return current;
      const text = value.trim();
      if (field.emptyMeansDefault && !text) return field.default;
      if (field.validate && !field.validate(text, context).ok) return current;
      return text;
    }
    default:
      return current;
  }
}

function readPath(root: unknown, path: readonly string[]): unknown {
  let value = root;
  for (const part of path) {
    if (!isPlainRecord(value)) return undefined;
    value = value[part];
  }
  return value;
}

/**
 * The text a stored value holds. A keep field must not fall back to a default
 * that widens access: a list of strings is read as one rule per line, and any
 * other non-text value becomes the placeholder. `undefined` means "use the default".
 */
function storedText(field: TextField, raw: unknown): string | undefined {
  if (typeof raw === "string") return raw;
  if (raw === undefined || field.onInvalid !== "keep") return undefined;
  if (!Array.isArray(raw) || raw.length === 0 || !raw.every((item) => typeof item === "string")) return UNREADABLE_TEXT;
  return raw.join("\n");
}

/**
 * What a keep field loads when data.json holds no text for it (null, an object).
 * It fails the allowlist and URL checks, so it allows no host and calls no
 * gateway; as an ignore rule it matches no real file.
 */
export const UNREADABLE_TEXT = "<unreadable stored value>";

/** A validator note without its "not saved" tail, which does not fit a load. */
function loadMessage(message: string): string {
  return message.replace(/\s*[^.]*\b(?:saved|stays)\b[^.]*\.\s*$/i, "").trim();
}

/**
 * Stored values a load kept although the settings tab would refuse them
 * (fields marked `onInvalid: "keep"`). One line each, for a notice.
 */
export function storedValueProblems(spec: SettingsGroupSpec, settings: unknown, context: FieldContext): string[] {
  const problems: string[] = [];
  forEachField(spec, (path, field) => {
    if (field.kind !== "text" || field.onInvalid !== "keep" || !field.validate) return;
    const value = readPath(settings, path);
    if (typeof value !== "string") return;
    if (value === UNREADABLE_TEXT) {
      problems.push(`${field.label ?? path.join(".")}: the stored value is not text, so it was replaced with ${UNREADABLE_TEXT}`);
      return;
    }
    const result = field.validate(value, context);
    if (!result.ok) problems.push(`${field.label ?? path.join(".")}: ${loadMessage(result.message)}`);
  });
  return problems;
}

/** Where a secret value and its id live in the settings, and the id's default. */
export interface SecretSlot {
  readonly valuePath: readonly string[];
  readonly secretIdPath: readonly string[];
  readonly defaultSecretId: string;
}

/** Every secret field of the spec with its sibling id field. */
export function secretSlotsFrom(spec: SettingsGroupSpec): SecretSlot[] {
  const slots: SecretSlot[] = [];
  forEachField(spec, (path, field) => {
    if (field.kind !== "secret") return;
    const secretIdPath = [...path.slice(0, -1), field.idKey];
    const idField = fieldAt(spec, secretIdPath.join("."));
    if (idField?.kind !== "secretId") throw new Error(`settings spec: ${path.join(".")} names no secret id field ${field.idKey}`);
    slots.push({ valuePath: path, secretIdPath, defaultSecretId: idField.default });
  });
  return slots;
}


interface PreservedSetting {
  path: string[];
  raw: unknown;
  healed: unknown;
}

/** Raw values from a newer 1.x that this build healed in memory, kept for the next save. */
const PRESERVED_SETTINGS = Symbol("agentic-chat.preserved-settings");

/**
 * Remember values a newer 1.x could read: an unknown enum or approval value is
 * healed to a safe default at runtime, but the next save keeps the stored value
 * (A01-M23). A value the user changes in this build replaces it.
 */
export function preserveUnknownSettingValues(spec: SettingsGroupSpec, stored: unknown, healed: unknown): void {
  if (!stored || typeof stored !== "object" || !healed || typeof healed !== "object") return;
  const out: PreservedSetting[] = [];
  walkSettings(spec, [], stored, healed, out);
  if (out.length > 0) {
    Object.defineProperty(healed, PRESERVED_SETTINGS, { value: out, enumerable: false, configurable: true });
  }
}

function walkSettings(node: SettingsGroupSpec, prefix: readonly string[], stored: object, healed: object, out: PreservedSetting[]): void {
  for (const [key, child] of Object.entries(node)) {
    const path = [...prefix, key];
    if (isFieldSpec(child)) preserveFieldValue(child, path, stored, healed, out);
    else walkSettings(child, path, stored, healed, out);
  }
}

function preserveFieldValue(child: FieldSpec, path: readonly string[], stored: object, healed: object, out: PreservedSetting[]): void {
  const raw = readPath(stored, path);
  const current = readPath(healed, path);
  if (child.kind === "enum" && typeof raw === "string" && !child.values.includes(raw) && raw !== current) {
    out.push({ path: [...path], raw, healed: current });
  } else if (child.kind === "map" && isApprovalMapPath(path)) {
    collectDroppedMapValues(raw, current, path, out);
  } else if (path.length === 1 && path[0] === "profiles") {
    collectUnknownProfileThinkingLevels(raw, current, out);
  }
}

function collectUnknownProfileThinkingLevels(raw: unknown, healed: unknown, out: PreservedSetting[]): void {
  if (!isPlainRecord(raw) || !isPlainRecord(healed)) return;
  for (const [id, rawEntry] of Object.entries(raw)) {
    if (isUnsafeKey(id) || !isPlainRecord(rawEntry)) continue;
    const healedEntry = Object.prototype.hasOwnProperty.call(healed, id) ? healed[id] : undefined;
    if (!isPlainRecord(healedEntry)) continue;
    const rawLevel = rawEntry.thinkingLevel;
    const healedLevel = healedEntry.thinkingLevel;
    if (typeof rawLevel === "string" && typeof healedLevel === "string" && rawLevel !== healedLevel) {
      out.push({ path: ["profiles", id, "thinkingLevel"], raw: rawLevel, healed: healedLevel });
    }
  }
}

function isApprovalMapPath(path: readonly string[]): boolean {
  return path.length === 2 && path[0] === "approval" && (path[1] === "perTool" || path[1] === "perMcpTool");
}

function isUnsafeKey(key: string): boolean {
  return key === "__proto__" || key === "constructor" || key === "prototype";
}

function collectDroppedMapValues(raw: unknown, healed: unknown, path: readonly string[], out: PreservedSetting[]): void {
  if (!isPlainRecord(raw)) return;
  const healedMap = isPlainRecord(healed) ? healed : {};
  if (path[1] === "perTool") collectDroppedToolValues(raw, healedMap, path, out);
  else collectDroppedMcpValues(raw, healedMap, path, out);
}

function collectDroppedToolValues(raw: Record<string, unknown>, healedMap: Record<string, unknown>, path: readonly string[], out: PreservedSetting[]): void {
  for (const [key, value] of Object.entries(raw)) {
    if (isUnsafeKey(key) || typeof value !== "string") continue;
    if (Object.prototype.hasOwnProperty.call(healedMap, key)) continue;
    out.push({ path: [...path, key], raw: value, healed: undefined });
  }
}

function collectDroppedMcpValues(raw: Record<string, unknown>, healedMap: Record<string, unknown>, path: readonly string[], out: PreservedSetting[]): void {
  for (const [serverId, rows] of Object.entries(raw)) {
    if (isUnsafeKey(serverId) || !isPlainRecord(rows)) continue;
    const healedRows = isPlainRecord(healedMap[serverId]) ? healedMap[serverId] : {};
    for (const [toolName, value] of Object.entries(rows)) {
      if (isUnsafeKey(toolName) || typeof value !== "string") continue;
      if (Object.prototype.hasOwnProperty.call(healedRows, toolName)) continue;
      out.push({ path: [...path, serverId, toolName], raw: value, healed: undefined });
    }
  }
}

/** Drop preserved future values for a path once the user writes it explicitly. */
export function clearPreservedSetting(settings: unknown, path: readonly string[]): void {
  if (!settings || typeof settings !== "object") return;
  const entries = (settings as Record<PropertyKey, unknown>)[PRESERVED_SETTINGS] as PreservedSetting[] | undefined;
  if (!entries || entries.length === 0) return;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const candidate = entries[index].path;
    if (candidate.length === path.length && candidate.every((part, i) => part === path[i])) {
      entries.splice(index, 1);
    }
  }
}

/** Overlay preserved newer values onto the settings clone about to be saved. */
export function restorePreservedSettingValues(current: unknown, target: unknown): void {
  if (!current || typeof current !== "object" || !target || typeof target !== "object") return;
  const entries = (current as Record<PropertyKey, unknown>)[PRESERVED_SETTINGS] as PreservedSetting[] | undefined;
  if (!entries) return;
  for (const entry of entries) {
    const now = readPath(current, entry.path);
    if (!Object.is(now, entry.healed)) continue;
    writePathSafe(target as Json, entry.path, entry.raw);
  }
}

function writePathSafe(root: Json, path: readonly string[], value: unknown): void {
  let node = root;
  for (const part of path.slice(0, -1)) {
    const existing = Object.prototype.hasOwnProperty.call(node, part) ? node[part] : undefined;
    if (!isPlainRecord(existing)) {
      const created: Json = {};
      defineOwnValue(node, part, created);
      node = created;
    } else {
      node = existing;
    }
  }
  const last = path.at(-1);
  if (last !== undefined) defineOwnValue(node, last, value);
}
