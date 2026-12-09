import * as path from "path";
import { parseObsidianVersions } from "wdio-obsidian-service";
import { e2eObsidianVersions } from "../scripts/lib/obsidian-version.mjs";
import { env } from "process";
import { browser } from "@wdio/globals";
import { collectE2EFailureArtifacts } from "../test/e2e/support/failure-artifacts";

// wdio-obsidian-service downloads + sandboxes Obsidian builds into this directory.
const cacheDir = path.resolve(".obsidian-cache");
const externalChromedriverPort = env.WDIO_EXTERNAL_CHROMEDRIVER_PORT
  ? Number(env.WDIO_EXTERNAL_CHROMEDRIVER_PORT)
  : undefined;
const mobileViewport = env.AGENTIC_CHAT_E2E_MOBILE_VIEWPORT === "1";
const mobileViewportWidth = Number(env.AGENTIC_CHAT_E2E_VIEWPORT_WIDTH || 390);
const mobileViewportHeight = Number(env.AGENTIC_CHAT_E2E_VIEWPORT_HEIGHT || 844);
const probeMode = env.AGENTIC_CHAT_PROBE === "1";
const windowSize = parseWindowSize(env.AGENTIC_CHAT_E2E_WINDOW_SIZE);
// A recorded probe needs a real display; headless has no drawable surface.
const headless = !probeMode && env.AGENTIC_CHAT_E2E_HEADLESS === "1";

function parseWindowSize(value: string | undefined): { width: number; height: number } | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  const match = /^(\d+)x(\d+)$/.exec(trimmed);
  if (!match) throw new Error(`AGENTIC_CHAT_E2E_WINDOW_SIZE must look like 1440x1000, got ${trimmed}`);
  return { width: Number(match[1]), height: Number(match[2]) };
}

const defaultSpecs = mobileViewport
  ? ["../test/e2e/specs/mobile-viewport.e2e.ts"]
  : ["../test/e2e/specs/**/*.e2e.ts"];
const configSpecs = probeMode ? ["../test/e2e/probe/**/*.e2e.ts"] : defaultSpecs;
const configExclude = probeMode || mobileViewport ? [] : ["../test/e2e/specs/mobile-viewport.e2e.ts"];

if (externalChromedriverPort !== undefined && !Number.isInteger(externalChromedriverPort)) {
  throw new Error(`WDIO_EXTERNAL_CHROMEDRIVER_PORT must be an integer, got ${env.WDIO_EXTERNAL_CHROMEDRIVER_PORT}`);
}

function localDriverEnv(): NodeJS.ProcessEnv {
  const driverEnv: NodeJS.ProcessEnv = {
    ...env,
    NO_PROXY: "localhost,127.0.0.1,::1",
    no_proxy: "localhost,127.0.0.1,::1",
    NODE_OPTIONS: "",
  };

  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) {
    delete driverEnv[key];
  }

  return driverEnv;
}

function obsidianProxyArgs(): string[] {
  const proxyServer = normalizeProxyServer(
    env.AGENTIC_CHAT_E2E_PROXY_SERVER ??
      env.OBSIDIAN_PROXY_SERVER ??
      env.HTTPS_PROXY ??
      env.HTTP_PROXY ??
      env.https_proxy ??
      env.http_proxy,
  );
  if (!proxyServer) return [];
  const bypassList = env.AGENTIC_CHAT_E2E_PROXY_BYPASS_LIST ?? env.OBSIDIAN_PROXY_BYPASS_LIST ?? "localhost;127.0.0.1;::1;<local>";
  return [`--proxy-server=${proxyServer}`, `--proxy-bypass-list=${bypassList}`];
}

function normalizeProxyServer(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  try {
    const url = new URL(trimmed);
    if (!["http:", "https:", "socks4:", "socks5:"].includes(url.protocol)) return trimmed.replace(/\/+$/, "");
    return `${url.protocol}//${url.host}`;
  } catch {
    return trimmed.replace(/\/+$/, "");
  }
}

function chromedriverOptions(): NonNullable<WebdriverIO.Capabilities["wdio:chromedriverOptions"]> {
  return {
    spawnOpts: {
      // Keep WDIO's parent process proxy-aware for downloads, but keep the local
      // chromedriver/Obsidian control plane off the corporate proxy path.
      env: localDriverEnv(),
    },
  } as unknown as NonNullable<WebdriverIO.Capabilities["wdio:chromedriverOptions"]>;
}

function viewportArgs(): string[] {
  if (!mobileViewport) return [];
  if (!Number.isInteger(mobileViewportWidth) || !Number.isInteger(mobileViewportHeight)) {
    throw new Error("AGENTIC_CHAT_E2E_VIEWPORT_WIDTH and AGENTIC_CHAT_E2E_VIEWPORT_HEIGHT must be integers.");
  }
  return [
    `--window-size=${mobileViewportWidth},${mobileViewportHeight}`,
    "--force-device-scale-factor=1",
    "--touch-events=enabled",
  ];
}

// Default: the pinned desktop build (scripts/lib/obsidian-version.mjs). The
// fixed-port runner supports one Obsidian version pair per invocation;
// `npm run test:e2e:matrix` loops over supported pairs (earliest + latest by
// default) for broader coverage.
const versions = await parseObsidianVersions(e2eObsidianVersions(env), { cacheDir });

// Base, local-only e2e config (D1). It boots Obsidian Desktop through Electron.
// `AGENTIC_CHAT_E2E_MOBILE_VIEWPORT=1` narrows that desktop runtime to a
// phone-sized viewport for layout/touch-path smoke tests; real Obsidian Mobile
// still needs the manual/ADB checklist in docs/development/mobile-testing.md.
/** `"1/2"` -> `{ current: 1, total: 2 }`; anything else -> undefined (run the whole suite). */
function shardFromEnv(value: string | undefined): { current: number; total: number } | undefined {
  const match = /^(\d+)\/(\d+)$/.exec(value ?? "");
  if (!match) return undefined;
  const current = Number(match[1]);
  const total = Number(match[2]);
  return current >= 1 && current <= total ? { current, total } : undefined;
}

export const config: WebdriverIO.Config = {
  runner: "local",
  framework: "mocha",
  // wdio 10 makes `$` throw when a selector matches more than one element. This
  // suite predates that and relies on first-match semantics for transcript
  // panels and session rows. Keep v9 behavior; adopting strict selectors is a
  // separate test-migration change, not part of the harness upgrade.
  strictSelectors: false,
  ...(externalChromedriverPort
    ? {
        hostname: env.WDIO_EXTERNAL_CHROMEDRIVER_HOST ?? "127.0.0.1",
        port: externalChromedriverPort,
      }
    : {}),

  specs: configSpecs,
  exclude: configExclude,

  // One Obsidian instance at a time keeps a local run simple and quiet. Two in
  // one machine are not safe (shared ports and CPU: 14 of 108 failed).
  maxInstances: Number(env.WDIO_MAX_INSTANCES || 1),
  // CI splits the suite over runners: WDIO_SHARD=1/2. Unset or malformed runs it all.
  ...(shardFromEnv(env.WDIO_SHARD) ? { shard: shardFromEnv(env.WDIO_SHARD) } : {}),

  capabilities: versions.map<WebdriverIO.Capabilities>(([appVersion, installerVersion]) => ({
    browserName: "obsidian",
    "wdio:obsidianOptions": {
      appVersion,
      installerVersion,
      emulateMobile: mobileViewport,
      // Load this repo's built plugin (needs `npm run build` first — `pretest:e2e` does it).
      plugins: [".."],
      // The service copies this into a throwaway sandbox per run — a fresh tmp vault.
      // The chaos runner seeds its own temp vault and passes it through this env.
      vault: env.AGENTIC_CHAT_E2E_VAULT?.trim() || "../test/e2e/vault",
    },
    "goog:chromeOptions": {
      ...(mobileViewport
        ? {
            mobileEmulation: {
              deviceMetrics: {
                width: mobileViewportWidth,
                height: mobileViewportHeight,
                pixelRatio: 1,
              },
            },
          }
        : {}),
      args: [
        // WSL can expose IPv6 loopback oddly; force Obsidian's DevTools endpoint
        // onto IPv4 so chromedriver does not exit with "IPv6 port not available".
        "--remote-debugging-address=127.0.0.1",
        // Headless run (display-less CI): AGENTIC_CHAT_E2E_HEADLESS=1 with a
        // complete local X/GTK/NSS lib stack (LD_LIBRARY_PATH) drives Obsidian
        // offscreen. Note: WebDriver getText() reads the accessibility tree,
        // which headless ozone does not build — assert via executeObsidian /
        // DOM textContent in headless mode, and run the full suite on a display.
        ...(headless
          ? [
              "--ozone-platform=headless",
              "--disable-gpu",
              "--disable-dev-shm-usage",
            ]
          : []),
        ...obsidianProxyArgs(),
        ...viewportArgs(),
        ...(!mobileViewport && windowSize
          ? [`--window-size=${windowSize.width},${windowSize.height}`, "--force-device-scale-factor=1"]
          : []),
      ],
    },
    "wdio:chromedriverOptions": chromedriverOptions(),
  })),

  services: ["obsidian"],
  // Wrapper around spec-reporter that prints the Obsidian version under test.
  reporters: ["obsidian"],

  mochaOpts: {
    ui: "bdd",
    timeout: 60 * 1000,
  },
  waitforInterval: 250,
  waitforTimeout: 5 * 1000,
  logLevel: "warn",

  cacheDir,

  // Deletes go to the vault's own `.trash` folder. The default system trash
  // needs a desktop trash service; under Xephyr or Xvfb without one, a trashed
  // file stays where it was and undo/delete specs fail on the host, not the
  // product (#393 T12).
  beforeSuite: async () => {
    await browser.executeObsidian(({ app }) => {
      (app.vault as unknown as { setConfig: (key: string, value: unknown) => void }).setConfig("trashOption", "local");
    });
  },

  afterTest: async (test, _context, result) => {
    await collectE2EFailureArtifacts({
      test,
      result,
      artifactsRoot: path.resolve("logs/e2e-artifacts"),
    });
  },

  // Import describe/it/expect explicitly in specs (keeps the lint/types honest).
  injectGlobals: false,
};
