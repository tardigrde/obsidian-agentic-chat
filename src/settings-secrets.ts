import { isModelProfile } from "./profiles";
import { MCP_SECRET_SLOTS, PROFILE_SECRET_SLOTS, SETTINGS_SECRET_SLOTS } from "./secrets/secret-store";
import type { AgenticChatSettings } from "./settings-schema";

/** A shorter value is not a usable secret, and replacing it would only garble the text. */
export const MIN_SECRET_LENGTH = 4;

/**
 * Every secret value the settings hold now (keys, tokens, passwords), longest
 * first, so a caller can cut them out of a text by value. A pattern cannot: a
 * gateway key or a password has no shape. `user:password` and `Bearer <token>`
 * also give their secret part, because an error may quote only that.
 */
export function configuredSecretValues(settings: AgenticChatSettings): string[] {
  const values = new Set<string>();
  const add = (value: unknown): void => {
    if (typeof value === "string") for (const part of secretParts(value)) values.add(part);
  };
  for (const slot of SETTINGS_SECRET_SLOTS) add(slot.valuePath.reduce<unknown>((holder, key) => field(holder, key), settings));
  for (const [id, profile] of Object.entries(settings.profiles ?? {})) {
    if (!isModelProfile(id, profile)) continue;
    for (const slot of PROFILE_SECRET_SLOTS) add(profile[slot.key]);
  }
  for (const state of Object.values(settings.plugins.mcpState ?? {})) {
    for (const slot of MCP_SECRET_SLOTS) add(field(slot.scope === "oauth" ? state.oauth : state, slot.valueKey));
  }
  return [...values].sort((left, right) => right.length - left.length);
}

/** A header can hold a scheme or a name before the key: take the key alone too. */
export function secretParts(value: string): string[] {
  const text = value.trim();
  return [text, text.slice(text.indexOf(":") + 1), text.split(/\s+/).at(-1) ?? ""].filter((part) => part.length >= MIN_SECRET_LENGTH);
}

function field(holder: unknown, key: string): unknown {
  return holder && typeof holder === "object" ? (holder as Record<string, unknown>)[key] : undefined;
}
