/** The TypeScript of a `.svelte` file, for the gates that parse source: each script block, and whether it is the module one. */
export function svelteScripts(text) {
  return [...text.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)].map(([, attributes, code]) => ({
    code,
    module: /(?:^|\s)(?:module|context=["']module["'])(?=\s|$)/.test(attributes),
  }));
}
