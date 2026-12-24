import { readFile } from "node:fs/promises";
import { compile } from "svelte/compiler";

/** Compile one `.svelte` file for the browser. A compiler warning fails, because no other check reads these files. */
function compileSvelte(source, filename) {
  const { js, css, warnings } = compile(source, { filename, generate: "client", runes: true, discloseVersion: false });
  const problems = warnings.map((warning) => `${warning.start?.line ?? 0}: ${warning.message}`);
  if (css) problems.push("0: put styles in styles.css, a <style> block is not in the bundle");
  if (problems.length > 0) throw new Error(problems.map((problem) => `${filename}:${problem}`).join("\n"));
  return js;
}

export const svelteEsbuild = {
  name: "svelte",
  setup(build) {
    build.onLoad({ filter: /\.svelte$/ }, async ({ path }) => {
      const { code, map } = compileSvelte(await readFile(path, "utf8"), path);
      return { loader: "js", contents: `${code}\n//# sourceMappingURL=${map.toUrl()}` };
    });
    // Svelte reads its build mode from `esm-env`. esbuild drops the development branches (4 kB) only for a named constant.
    build.onLoad({ filter: /[\\/]esm-env[\\/]index\.js$/ }, () => ({
      contents: "export const BROWSER = true, DEV = false, NODE = false;",
    }));
  },
};

export const svelteVite = {
  name: "svelte",
  // Vitest runs in Node, where `svelte` is the server build; `mount` needs the browser build.
  config: () => ({ resolve: { conditions: ["browser"] } }),
  transform: (code, id) => (id.endsWith(".svelte") ? compileSvelte(code, id) : undefined),
};
