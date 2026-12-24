import { readFile } from "node:fs/promises";
import { compile } from "svelte/compiler";

/** Compile one `.svelte` file for the browser. A compiler warning fails. */
function compileSvelte(source, filename, dev = false) {
  const { js, css, warnings } = compile(source, { filename, generate: "client", runes: true, discloseVersion: false, dev });
  const problems = warnings.map((warning) => `${warning.start?.line ?? 0}: ${warning.message}`);
  if (css) problems.push("0: put styles in styles.css, a <style> block is not in the bundle");
  if (problems.length > 0) throw new Error(problems.map((problem) => `${filename}:${problem}`).join("\n"));
  return js;
}

/** A dev bundle keeps Svelte's runtime warnings; a production one drops them (4 kB). */
export const svelteEsbuild = ({ production }) => ({
  name: "svelte",
  setup(build) {
    build.onLoad({ filter: /\.svelte$/ }, async ({ path }) => {
      const { code, map } = compileSvelte(await readFile(path, "utf8"), path, !production);
      return { loader: "js", contents: `${code}\n//# sourceMappingURL=${map.toUrl()}` };
    });
    // Svelte reads its build mode from `esm-env`. esbuild drops the development branches only for a named constant.
    build.onLoad({ filter: /[\\/]esm-env[\\/]index\.js$/ }, () => ({
      contents: `export const BROWSER = true, DEV = ${!production}, NODE = false;`,
    }));
  },
});

export const svelteVite = {
  name: "svelte",
  // Vitest runs in Node, where `svelte` is the server build; `mount` needs the browser build.
  config: () => ({ resolve: { conditions: ["browser"] } }),
  transform: (code, id) => (id.endsWith(".svelte") ? compileSvelte(code, id) : undefined),
};
