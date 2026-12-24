import type { Plugin as EsbuildPlugin } from "esbuild";
import type { Plugin as VitePlugin } from "vitest/config";

export const svelteEsbuild: (options: { production: boolean }) => EsbuildPlugin;
export const svelteVite: VitePlugin;
