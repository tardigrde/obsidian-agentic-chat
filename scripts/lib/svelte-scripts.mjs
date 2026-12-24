const QUOTED = /"[^"]*"|'[^']*'/g;

/** The TypeScript of a `.svelte` file, for the gates that parse source: each script block, and whether it is the module one. */
export function svelteScripts(text) {
  // A quoted attribute can hold `>`: generics="T extends Record<string, unknown>".
  return [...text.matchAll(/<script\b((?:"[^"]*"|'[^']*'|[^"'>])*)>([\s\S]*?)<\/script>/g)].map(([, attributes, code]) => ({
    code,
    module: /\scontext\s*=\s*["']module["']/.test(attributes) || /\smodule(?=\s|$)/.test(attributes.replace(QUOTED, "")),
  }));
}
