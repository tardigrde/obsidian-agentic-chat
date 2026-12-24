import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";
import { svelteEsbuild } from "../../scripts/lib/svelte-plugin.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));

describe("checks on .svelte files", () => {
  it("lints a component with the rules for src, type-aware ones included", async () => {
    const eslint = new ESLint({ cwd: root, overrideConfigFile: "config/eslint.config.mjs" });
    const component = [
      '<script lang="ts">',
      "  const unused = 1;",
      "  async function save(): Promise<void> {}",
      "  function click(event: MouseEvent): void {",
      "    save();",
      "    (event.currentTarget as HTMLElement).innerHTML = String(event.detail);",
      "  }",
      "</script>",
      "<button onclick={click}>{@html location.hash}</button>",
    ].join("\n");
    const [result] = await eslint.lintText(component, { filePath: "src/ui/session-list.svelte" });
    expect(result?.messages.map((message) => message.ruleId).sort()).toEqual([
      "@typescript-eslint/no-floating-promises",
      "@typescript-eslint/no-unused-vars",
      "no-unsanitized/property",
      "svelte/no-at-html-tags",
    ]);
  }, 60_000);

  it.each([
    ["obsidian", ["no-restricted-syntax", "obsidianmd/prefer-active-doc", "obsidianmd/prefer-create-el", "obsidianmd/prefer-window-timers"]],
    ["sonar", ["sonarjs/no-nested-conditional"]],
  ])("applies the %s rules to a component", async (name, expected) => {
    const eslint = new ESLint({ cwd: root, overrideConfigFile: `config/eslint.${name}.mjs` });
    const component = [
      '<script lang="ts">',
      "  function click(event: MouseEvent): void {",
      '    const line = document.createElement(event.altKey ? "p" : event.shiftKey ? "b" : "i");',
      "    setTimeout(() => line.remove(), 5);",
      "  }",
      "</script>",
      "<button onclick={click}>x</button>",
    ].join("\n");
    const [result] = await eslint.lintText(component, { filePath: "src/ui/session-list.svelte" });
    expect(result?.messages.map((message) => message.ruleId).sort()).toEqual(expected);
  }, 60_000);

  it("keeps Svelte's development warnings in a dev bundle and drops them from production", async () => {
    const bundle = async (production: boolean): Promise<string> => {
      const result = await build({
        entryPoints: [`${root}src/ui/session-list.svelte`],
        bundle: true,
        write: false,
        format: "esm",
        external: ["obsidian"],
        minifySyntax: true,
        logLevel: "silent",
        plugins: [svelteEsbuild({ production })],
      });
      return result.outputFiles[0]?.text ?? "";
    };
    expect(await bundle(false)).toContain("[svelte] state_proxy_equality_mismatch");
    expect(await bundle(true)).not.toContain("[svelte] state_proxy_equality_mismatch");
  });
});
