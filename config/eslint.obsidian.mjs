/**
 * Scoped ESLint config for the official Obsidian community-plugin checks
 * (https://github.com/obsidianmd/eslint-plugin). Kept separate from the main
 * config/eslint.config.mjs because the plugin's recommended set enables type-aware
 * typescript-eslint rules that must run with the project tsconfig over `src`,
 * whereas the main config lints a broader file set (docs, configs) without type
 * info. Run via `npm run lint:obsidian`, which is part of `verify` and CI.
 *
 * This config also mirrors the rules behind the community-plugin review
 * warnings. Two review recommendations are intentional features, not lintable
 * defects: the vault tools enumerate files through the vault API (the ignore
 * list filters results; removing it removes the product), and Settings calls
 * `navigator.clipboard.writeText()` only when the user presses a Copy control.
 */
import path from "node:path";
import tsparser from "@typescript-eslint/parser";
import { defineConfig } from "eslint/config";
import obsidianmd from "eslint-plugin-obsidianmd";
import svelteParser from "svelte-eslint-parser";

/** The plugin names only .ts and .js files; give its TypeScript rules our components too. */
const recommended = [...obsidianmd.configs.recommended].map((config) =>
  config.files?.some((glob) => typeof glob === "string" && glob.startsWith("**/*.{ts,"))
    ? { ...config, files: [...config.files, "src/**/*.svelte"] }
    : config,
);

export default defineConfig([
  {
    ignores: [
      "node_modules/**",
      "main.js",
      "docs/**",
      "logs/**",
      ".obsidian-cache/**",
      "test/**",
      "scripts/**",
      "src/vendor/**",
    ],
  },
  ...recommended,
  {
    files: ["src/**/*.{ts,svelte}"],
    languageOptions: {
      parser: tsparser,
      globals: {
        Buffer: "readonly",
        process: "readonly",
        require: "readonly",
      },
      // Resolved from this file's folder (config/), not from the cwd.
      parserOptions: { project: path.join(import.meta.dirname, "tsconfig.eslint.json"), tsconfigRootDir: path.join(import.meta.dirname, ".."), extraFileExtensions: [".svelte"] },
    },
    rules: {
      // minAppVersion is 1.13.0, so the plugin's recommended no-deprecated
      // options would report SettingTab#display(). The declarative settings
      // migration is tracked separately; keep the method and allow only the
      // display() reference until that migration lands.
      "@typescript-eslint/no-deprecated": [
        "warn",
        {
          allow: [
            // Keep the older-iOS caret fallback allowed (same as the plugin default).
            { from: "lib", name: "caretRangeFromPoint" },
            { from: "package", package: "obsidian", name: "display" },
            { from: "file", name: "display" },
            // obsidian 1.16 deprecates instanceOf() for plain instanceof, which then works across
            // windows. minAppVersion is 1.13.0, where plain instanceof fails for popout-window
            // elements, so keep instanceOf() until minAppVersion reaches 1.16 (a contract break).
            { from: "package", package: "obsidian", name: "instanceOf" },
            { from: "file", name: "instanceOf" },
          ],
        },
      ],
      // Setting definitions are now implemented; let the rule warn if they go missing.
      "obsidianmd/settings-tab/prefer-setting-definitions": "warn",
      // display() is intentionally kept until the declarative settings migration
      // lands (separate change). The matching no-deprecated allow above scopes it.
      "obsidianmd/settings-tab/no-deprecated-display": "off",
      // Product UI copy intentionally keeps brand/API casing such as OpenRouter,
      // MCP, OAuth, and URL examples; sentence-case cleanup is a separate UX pass.
      "obsidianmd/ui/sentence-case": "off",
      // The community-plugin scan flags any `x.createElement(tag)`, including
      // `el.ownerDocument.createElement`, which the plugin rule above misses.
      // Use `parent.createEl(tag, {...})` (or createDiv/createSpan).
      "no-restricted-syntax": [
        "error",
        {
          selector: "CallExpression[callee.property.name=/^(createElement|createElementNS)$/]",
          message: "Use Obsidian's createEl/createDiv/createSpan/createSvg helpers (scan rule obsidianmd/prefer-create-el).",
        },
      ],
    },
  },
  {
    files: ["src/**/*.svelte"],
    languageOptions: { parser: svelteParser, parserOptions: { parser: tsparser } },
  },
]);
