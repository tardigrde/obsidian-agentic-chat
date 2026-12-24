import js from "@eslint/js";
import tseslint from "typescript-eslint";
import globals from "globals";
import noUnsanitized from "eslint-plugin-no-unsanitized";
import svelte from "eslint-plugin-svelte";
import { fileURLToPath } from "node:url";

const tsconfigRootDir = fileURLToPath(new URL("..", import.meta.url));

export default tseslint.config(
  {
    // Build output and deps are never linted.
    ignores: [
      "main.js",
      "node_modules/**",
      "scripts/build.mjs",
      "docs/.vitepress/cache/**",
      "docs/.vitepress/dist/**",
      "logs/**",
      ".obsidian-cache/**",
      // Copied into a release checkout and run there; it is not linted or type-checked (#290).
      "scripts/release-fixtures/**",
      "reports/**",
      "src/vendor/**",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  ...svelte.configs.recommended,
  {
    files: ["src/**/*.{ts,svelte}", "test/**/*.ts", "*.ts", "*.mjs", "*.mts", "scripts/**/*.mjs", "config/**/*.{mjs,mts,ts}"],
    plugins: {
      "no-unsanitized": noUnsanitized,
    },
    languageOptions: {
      // The plugin runs in the Obsidian renderer (DOM) on top of Node APIs.
      globals: { ...globals.browser, ...globals.node },
    },
    rules: {
      // Allow intentionally-unused args/vars when prefixed with `_` (e.g. destructured drops).
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrors: "none" },
      ],
      "no-console": ["warn", { allow: ["warn", "error"] }],
    },
  },
  {
    files: ["src/**/*.{ts,svelte}"],
    rules: {
      "no-unsanitized/method": "error",
      "no-unsanitized/property": "error",
    },
  },
  {
    files: ["src/**/*.{ts,svelte}"],
    ignores: ["src/utils/errors.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: "FunctionDeclaration[id.name='errorMessage']",
          message: "Use errorMessage from src/utils/errors.ts.",
        },
      ],
    },
  },
  {
    files: ["src/**/*.{ts,svelte}"],
    ignores: [
      // The envelope lives here; this is the one place the literal shape is allowed.
      "src/tools/result.ts",
    ],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "Property[key.name='content'] > ArrayExpression > ObjectExpression > Property[key.name='type'][value.value='text']",
          message: "Use toolResult() or untrustedToolResult() from src/tools/result.ts.",
        },
        {
          selector:
            "Property[key.name='content'] > ArrayExpression > ObjectExpression > Property[key.name='type'] > TSAsExpression > Literal[value='text']",
          message: "Use toolResult() or untrustedToolResult() from src/tools/result.ts.",
        },
      ],
    },
  },
  {
    // Layering: `src/settings.ts` is the settings tab (UI). Agent, tool, MCP,
    // and other non-UI modules read settings types and helpers from
    // `settings-schema.ts`, so the tab never enters their import graph.
    files: ["src/*/**/*.{ts,svelte}"],
    ignores: ["src/ui/**"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              regex: "^(\\.\\./)+settings$",
              message: "Import settings types and helpers from settings-schema; settings.ts is the UI tab.",
            },
          ],
        },
      ],
    },
  },
  {
    // The TypeScript parser for <script lang="ts">.
    files: ["src/**/*.svelte"],
    languageOptions: { parserOptions: { parser: tseslint.parser } },
  },
  {
    files: [
      "src/**/*.{ts,svelte}",
      "test/**/*.ts",
      "scripts/**/*.ts",
      "config/vitest.config.ts",
      "config/vitest.live.config.ts",
      "config/wdio.conf.mts",
    ],
    languageOptions: {
      parserOptions: {
        project: ["./config/tsconfig.eslint.json", "./config/tsconfig.e2e.json"],
        tsconfigRootDir,
        extraFileExtensions: [".svelte"],
      },
    },
    rules: {
      "@typescript-eslint/no-floating-promises": "error",
    },
  },
);
