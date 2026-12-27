import esbuild from "esbuild";
import { rmSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { svelteEsbuild } from "./lib/svelte-plugin.mjs";

const banner = `/*
Bundled build of the Agentic Chat plugin.
Sources: https://github.com/tardigrde/obsidian-agentic-chat
Third-party notices: https://github.com/tardigrde/obsidian-agentic-chat/blob/main/THIRD_PARTY_NOTICES.md
*/`;

const production = process.argv[2] === "production";
const outfile = process.env.AGENTIC_CHAT_OUTFILE || "main.js";
const enableE2EStream = !production || process.env.AGENTIC_CHAT_ENABLE_E2E_STREAM === "1";
const piAiProviderPath = fileURLToPath(import.meta.resolve("@earendil-works/pi-ai/api/openai-completions"));
const piAiDistDir = path.dirname(path.dirname(piAiProviderPath));
const disabledE2EStreamPath = path.join(process.cwd(), "src", "agent", "e2e-stream-disabled.ts");
const piAiModelsStubPath = path.join(process.cwd(), "src", "vendor", "pi-ai-models-stub.js");

/**
 * pi-agent-core imports the broad pi-ai entry point, which registers every
 * provider and probes Node.js APIs. The plugin only supports the
 * openai-completions transport, so expose a browser-safe subset at bundle time.
 *
 * Since pi 1.0.0 the agent owns the system prompt as a transcript message, so
 * pi-agent-core needs the transcript replay helpers (`normalizeContext`,
 * `getCurrentTools`, `getCurrentSystemPrompt`, `toToolDeclaration`,
 * `getToolStateChanges`, ...) rather than plain message fields. Keep this list
 * in sync with the pi-ai imports in `pi-agent-core/dist/agent.js`,
 * `agent-loop.js`, and `proxy.js`; `npm run build` fails loudly when a
 * required symbol is missing. (The reverse is not enforced: the list also
 * carries entries nothing imports any more, which are tree-shaken away.)
 */

const piAiMobileEntry = {
  name: "pi-ai-mobile-entry",
  setup(build) {
    build.onResolve({ filter: /^@earendil-works\/pi-ai$/ }, () => ({
      path: "pi-ai-mobile-entry",
      namespace: "agentic-chat",
    }));
    build.onLoad({ filter: /.*/, namespace: "agentic-chat" }, () => ({
      loader: "js",
      resolveDir: process.cwd(),
      contents: `
        export { calculateCost, createModels, createProvider } from ${JSON.stringify(path.join(piAiDistDir, "models.js"))};
        export {
          EventStream,
          AssistantMessageEventStream,
          createAssistantMessageEventStream
        } from ${JSON.stringify(path.join(piAiDistDir, "utils/event-stream.js"))};
        export { parseStreamingJson } from ${JSON.stringify(path.join(piAiDistDir, "utils/json-parse.js"))};
        export { ToolCallArgumentsStream } from ${JSON.stringify(path.join(piAiDistDir, "utils/streaming-json.js"))};
        export { mergeClientIdentity, PI_ATTRIBUTION } from ${JSON.stringify(path.join(piAiDistDir, "utils/identity.js"))};
        export { validateToolArguments } from ${JSON.stringify(path.join(piAiDistDir, "utils/validation.js"))};
        export { uuidv7 } from ${JSON.stringify(path.join(piAiDistDir, "utils/uuid.js"))};
        export { contentText } from ${JSON.stringify(path.join(piAiDistDir, "utils/text.js"))};
        export {
          createInitialSystemMessage,
          getCurrentSystemMessage,
          getCurrentSystemPrompt,
          getCurrentTools,
          getToolStateChanges,
          normalizeContext,
          toToolDeclaration
        } from ${JSON.stringify(path.join(piAiDistDir, "utils/transcript.js"))};
        export { retryAssistantCall } from ${JSON.stringify(path.join(piAiDistDir, "utils/retry.js"))};
        export { isRetryableAssistantError } from ${JSON.stringify(path.join(piAiDistDir, "utils/retry.js"))};
        export { isContextOverflow, isRecoverableLength } from ${JSON.stringify(path.join(piAiDistDir, "utils/overflow.js"))};
      `,
    }));
  },
};

/**
 * pi-ai's provider-env util carries a Bun sandbox fallback that requires
 * node:fs. Obsidian never runs under Bun, so substitute the browser-safe
 * override + process.env resolution and keep node:fs out of the bundle.
 */
const piAiProviderEnvStub = {
  name: "pi-ai-provider-env-stub",
  setup(build) {
    const providerEnvPath = path.join(piAiDistDir, "utils", "provider-env.js");
    build.onLoad({ filter: /utils[\\/]provider-env\.js$/ }, (args) => {
      if (path.resolve(args.path) !== path.resolve(providerEnvPath)) return undefined;
      return {
        loader: "js",
        contents: `
          export function getProviderEnvValue(name, env) {
            return env?.[name] || (typeof process !== "undefined" ? process.env[name] : undefined) || undefined;
          }
        `,
      };
    });
  },
};

const e2eStreamBuildGate = {
  name: "agentic-chat-e2e-stream-gate",
  setup(build) {
    if (enableE2EStream) return;
    build.onResolve({ filter: /^\.\/agent\/e2e-stream$/ }, (args) => {
      if (!args.importer.endsWith(path.join("src", "main.ts"))) return undefined;
      return { path: disabledE2EStreamPath };
    });
  },
};

const piAiModelsStub = {
  name: "pi-ai-models-stub",
  setup(build) {
    build.onResolve({ filter: /models\.generated\.js$/ }, (args) => {
      if (!args.importer.includes("pi-ai")) return undefined;
      return { path: piAiModelsStubPath };
    });
  },
};

/**
 * The script worker (src/codemode/worker/worker-main.ts, with psychoscript and
 * acorn) is bundled on its own and embedded as text, because the community
 * installer ships only main.js, manifest.json, and styles.css. The plugin
 * starts it from a Blob URL. Watch mode rebuilds it when a worker file changes.
 */
const codemodeWorkerSource = {
  name: "codemode-worker-source",
  setup(build) {
    build.onResolve({ filter: /^codemode-worker-source$/ }, () => ({ path: "codemode-worker-source", namespace: "codemode-worker" }));
    build.onLoad({ filter: /.*/, namespace: "codemode-worker" }, async () => {
      const result = await esbuild.build({
        entryPoints: ["src/codemode/worker/worker-main.ts"],
        bundle: true,
        write: false,
        format: "iife",
        platform: "browser",
        // psychoscript asks for Chrome 140 / Safari 18.2; worker-main.ts and codemode/availability.ts handle older engines.
        target: "es2022",
        minify: production,
        legalComments: "eof",
        metafile: true,
        logLevel: "warning",
      });
      return {
        loader: "js",
        contents: `export default ${JSON.stringify(result.outputFiles[0].text)};`,
        watchFiles: Object.keys(result.metafile.inputs).map((file) => path.resolve(file)),
      };
    });
  },
};

/** External only when asked: a chaos run reads it to map coverage back to src/. */
function sourcemapKind() {
  if (process.env.AGENTIC_CHAT_SOURCEMAP === "1") return "external";
  return production ? false : "inline";
}

const context = await esbuild.context({
  banner: { js: banner },
  entryPoints: ["src/main.ts"],
  bundle: true,
  plugins: [piAiMobileEntry, piAiProviderEnvStub, piAiModelsStub, e2eStreamBuildGate, codemodeWorkerSource, svelteEsbuild({ production })],
  external: [
    "obsidian",
    "electron",
    "@codemirror/*",
    "@lezer/*",
  ],
  format: "cjs",
  target: "es2020",
  define: {
    __AGENTIC_CHAT_ENABLE_E2E_STREAM__: JSON.stringify(enableE2EStream),
  },
  logLevel: "info",
  legalComments: production ? "eof" : "inline",
  minify: production,
  // AGENTIC_CHAT_SOURCEMAP=1 writes main.js.map next to an unchanged main.js (chaos runs measure coverage with it).
  sourcemap: sourcemapKind(),
  treeShaking: true,
  outfile,
});

// A map from an earlier build would place this build's coverage in the wrong lines.
if (sourcemapKind() !== "external") rmSync(`${outfile}.map`, { force: true });

if (production) {
  await context.rebuild();
  process.exit(0);
} else {
  await context.watch();
}
