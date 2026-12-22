// Bun preload for tear runs: the `obsidian` npm package ships types only,
// so override the bare import with the same mock Vitest uses (see
// resolve.alias in config/vitest.config.ts). `build.module` is used
// because tear loads the test file with a dynamic import, and plain
// onResolve plugins do not apply to dynamic imports in Bun.
declare const Bun: {
  plugin(plugin: {
    name: string;
    setup(build: {
      module(specifier: string, callback: () => { contents: string; loader: string }): void;
    }): void;
  }): void;
};

const mockUrl = new URL("../mocks/obsidian.ts", import.meta.url).href;

// Vitest's setup adds this shim; Bun has no `window`, and agent/MCP code
// calls window.setTimeout at runtime.
(globalThis as { window?: unknown }).window ??= globalThis;

Bun.plugin({
  name: "obsidian-mock",
  setup(build) {
    build.module("obsidian", () => ({
      contents: `export * from ${JSON.stringify(mockUrl)};`,
      loader: "js",
    }));
    // The build embeds the worker bundle; the models play the worker themselves.
    build.module("codemode-worker-source", () => ({ contents: 'export default "";', loader: "js" }));
  },
});
