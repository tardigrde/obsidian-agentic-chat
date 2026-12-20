import { describe, expect, it } from "vitest";
import { validatedTextRow } from "../../../src/settings-definition-kit";
import {
  validateAllowedHosts,
  validateHttpEndpoint,
  validateIgnoreRules,
  validateNoProxy,
  validatePluginsFolder,
  validateProxyUrl,
  validateRequiredHttpUrl,
  validateServerId,
  validateServerName,
  validateToolGlobs,
} from "../../../src/settings-validation";
import { normalizeAllowedHosts } from "../../../src/tools/web-allowlist";
import { normalizeProxyUrl } from "../../../src/network/proxy";
import { createFileSystemDenyMatcher } from "../../../src/vault/file-system-sandbox";

const rejected = (value: { ok: boolean }): boolean => !value.ok;

describe("settings validation: an invalid value is named, never kept silently", () => {
  it("Allowed hosts: a typo is rejected, because the loader would turn it into 'allow any host'", () => {
    // The old behavior: every token invalid -> "" -> any public host allowed, with no note.
    expect(normalizeAllowedHosts("example.com:8080")).toBe("");
    expect(rejected(validateAllowedHosts("example.com:8080"))).toBe(true);
    expect(rejected(validateAllowedHosts("https://example.com"))).toBe(true);
    expect(validateAllowedHosts("example.com, *.wikipedia.org")).toEqual({ ok: true });
    expect(validateAllowedHosts("")).toEqual({ ok: true });
    for (const bad of ["*.", "foo*bar", "example..com", "-a.com", "a-.com"]) {
      expect(rejected(validateAllowedHosts(bad)), bad).toBe(true);
    }
    for (const good of ["*", ".example.com", "*.example.com", "my-host.example.com", "localhost"]) {
      expect(validateAllowedHosts(good), good).toEqual({ ok: true });
    }
  });

  it("Allowed hosts: an international host name is accepted and saved as punycode", () => {
    expect(validateAllowedHosts("münchen.de")).toEqual({ ok: true });
    expect(validateAllowedHosts("*.münchen.de")).toEqual({ ok: true });
    expect(normalizeAllowedHosts("münchen.de")).toBe("xn--mnchen-3ya.de");
  });

  it("Ignored paths: a rule the matcher drops is rejected at once (a private path must not look protected)", () => {
    const tooLong = `${"a".repeat(201)}/`;
    const deep = "**/a/**/b/**/c/**/d/**/e";
    const matcher = createFileSystemDenyMatcher(tooLong);
    expect(matcher(`${"a".repeat(201)}/note.md`)).toBe(false); // dropped silently before this change
    expect(rejected(validateIgnoreRules(tooLong))).toBe(true);
    expect(rejected(validateIgnoreRules(deep))).toBe(true);
    const many = Array.from({ length: 300 }, (_, i) => `Private${i}/`).join("\n");
    expect(rejected(validateIgnoreRules(many))).toBe(true);
    expect(validateIgnoreRules("Private/, *.secret.md, #private, private=true")).toEqual({ ok: true });
    expect(validateIgnoreRules("")).toEqual({ ok: true });
  });

  it("Proxy URL: a scheme the tunnel cannot use is rejected, not erased on the next load", () => {
    expect(normalizeProxyUrl("socks5://proxy:1080")).toBe("");
    expect(rejected(validateProxyUrl("socks5://proxy:1080"))).toBe(true);
    expect(rejected(validateProxyUrl("https://proxy:8080"))).toBe(true);
    expect(rejected(validateProxyUrl("not a url"))).toBe(true);
    expect(validateProxyUrl("http://user:pass@192.0.2.10:3128")).toEqual({ ok: true });
    expect(validateProxyUrl("")).toEqual({ ok: true });
  });

  it("the other rows reject what the loader would drop or rewrite", () => {
    expect(rejected(validateNoProxy("ex ample.com!"))).toBe(true);
    expect(validateNoProxy("localhost, 127.0.0.1")).toEqual({ ok: true });
    expect(rejected(validateHttpEndpoint("ftp://x.example/v1"))).toBe(true);
    expect(rejected(validateHttpEndpoint("otel.example.com"))).toBe(true);
    expect(validateHttpEndpoint("")).toEqual({ ok: true });
    expect(rejected(validateRequiredHttpUrl("   "))).toBe(true);
    expect(rejected(validatePluginsFolder("/etc"))).toBe(true);
    expect(rejected(validatePluginsFolder("a/../b"))).toBe(true);
    expect(validatePluginsFolder(".agentic-plugins")).toEqual({ ok: true });
    expect(rejected(validateServerName("  "))).toBe(true);
    expect(rejected(validateServerId("My Server"))).toBe(true);
    expect(validateServerId("my_server")).toEqual({ ok: true });
    expect(rejected(validateToolGlobs("x".repeat(201)))).toBe(true);
    expect(rejected(validateToolGlobs(Array.from({ length: 101 }, (_, i) => `t${i}`).join("\n")))).toBe(true);
    expect(rejected(validateToolGlobs("a/**/**/**/**/**/**/**/z"))).toBe(true);
    expect(validateToolGlobs("read_*\nwrite_*")).toEqual({ ok: true });
  });
});

/** A tiny stand-in for the Obsidian Setting: only what validatedTextRow touches. */
function mountRow(validate: Parameters<typeof validatedTextRow>[0]["validate"], canonical?: (raw: string) => string) {
  const saved: string[] = [];
  const note = { text: "", setText(value: string) { this.text = value; } };
  const attrs = new Set<string>();
  const input = {
    value: "",
    listeners: {} as Record<string, () => void>,
    addEventListener(name: string, fn: () => void) { this.listeners[name] = fn; },
    addClass: () => undefined,
    setAttribute: (name: string) => attrs.add(name),
    removeAttribute: (name: string) => attrs.delete(name),
  };
  const setting = {
    descEl: { createDiv: () => note },
    setDesc: () => setting,
    addText: (build: (text: unknown) => void) => { build(textComponent); return setting; },
    addTextArea: (build: (text: unknown) => void) => { build(textComponent); return setting; },
  };
  const textComponent = {
    inputEl: input,
    setPlaceholder: () => textComponent,
    setDisabled: () => textComponent,
    setValue: (value: string) => { input.value = value; return textComponent; },
    getValue: () => input.value,
  };
  const def = validatedTextRow({
    name: "Row",
    desc: "d",
    get: () => "saved",
    validate,
    canonical,
    set: async (raw) => { saved.push(raw); },
  });
  (def as unknown as { render: (s: unknown) => void }).render(setting);
  const type = (raw: string, event: "input" | "change" = "input"): void => {
    input.value = raw;
    input.listeners[event]();
  };
  return { saved, note, input, attrs, type };
}

describe("validatedTextRow", () => {
  it("shows the note on the first bad keystroke and saves nothing", () => {
    const row = mountRow(validateAllowedHosts);
    row.type("e");
    expect(row.saved).toEqual(["e"]);
    row.type("example.com:");
    expect(row.note.text).toContain('"example.com:" is not a host name');
    expect(row.attrs.has("aria-invalid")).toBe(true);
    expect(row.saved).toEqual(["e"]);
    row.type("example.com:8080", "change");
    expect(row.saved).toEqual(["e"]);
  });

  it("clears the note and saves once the value is valid; blur writes the canonical form", () => {
    const row = mountRow(validateAllowedHosts, (raw) => normalizeAllowedHosts(raw));
    row.type("Example.COM");
    expect(row.note.text).toBe("");
    expect(row.saved).toEqual(["Example.COM"]);
    row.type("Example.COM", "change");
    expect(row.input.value).toBe("example.com");
    expect(row.saved.at(-1)).toBe("example.com");
  });
});
