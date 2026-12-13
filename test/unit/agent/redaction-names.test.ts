import { describe, expect, it } from "vitest";
import { isSensitiveKey, redactText, SECRET_KEY_NAMES } from "../../../src/privacy/redaction";

/**
 * Every spelling the secret-key table accepts, derived from SECRET_KEY_NAMES
 * itself (#426 item 16), so a new entry is tested without editing this file.
 * Each entry uses only two pattern forms: `[-_ ]?` (a separator) and
 * `(?:...)?` (an optional suffix). Anything else fails the shape test below.
 */
const SEPARATOR = "[-_ ]?";
const OPTIONAL = /\(\?:([a-z]+)\)\?/;

function spellings(pattern: string): string[] {
  const separator = pattern.indexOf(SEPARATOR);
  if (separator >= 0) {
    const head = pattern.slice(0, separator);
    const tail = pattern.slice(separator + SEPARATOR.length);
    return ["_", "-", " ", ""].flatMap((sep) => spellings(`${head}${sep}${tail}`));
  }
  const optional = OPTIONAL.exec(pattern);
  if (optional) {
    const [whole, suffix] = optional;
    return [pattern.replace(whole, ""), pattern.replace(whole, suffix ?? "")].flatMap(spellings);
  }
  return [pattern];
}

const SECRET_NAMES = [...new Set(SECRET_KEY_NAMES.flatMap(spellings))];

describe("secret key names", () => {
  it.each([...SECRET_KEY_NAMES])("%s expands to plain spellings only", (pattern) => {
    for (const name of spellings(pattern)) expect(name).toMatch(/^[a-z _-]+$/);
  });

  it.each(SECRET_NAMES)("treats %s as a secret in keys and text", (name) => {
    const value = "abc123secret";
    expect(isSensitiveKey(name)).toBe(true);
    const redacted = redactText(`${name}=${value}`);
    expect(redacted).toContain("[redacted]");
    expect(redacted).not.toContain(value);
  });
});
