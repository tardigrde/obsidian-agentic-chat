/**
 * ESLint config for the local Sonar step in `verify -- check`. It adds
 * eslint-plugin-sonarjs to the normal config over `src/`, with the two
 * rules that are mostly false positives in this code base off. The check runs
 * it only on lines changed against the merge base (like Sonar's "new code").
 */
import base from "./eslint.config.mjs";
import sonarjs from "eslint-plugin-sonarjs";

export default [
  ...base,
  {
    files: ["src/**/*.{ts,svelte}"],
    ...sonarjs.configs.recommended,
    rules: {
      ...sonarjs.configs.recommended.rules,
      "sonarjs/null-dereference": "off",
      "sonarjs/function-return-type": "off",
    },
  },
];
