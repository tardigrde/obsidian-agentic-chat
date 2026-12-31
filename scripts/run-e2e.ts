import { spawn, spawnSync, type ChildProcess, type ChildProcessByStdio } from "node:child_process";
import net from "node:net";
import path from "node:path";
import process from "node:process";
import type { Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import ObsidianLauncher from "obsidian-launcher";
import { driverPortCandidates, driverStartedOn, isPortFree } from "./e2e-ports";
import { parseObsidianVersions } from "wdio-obsidian-service";
import { e2eObsidianVersions } from "./lib/obsidian-version.mjs";
import { displayEnv, needsHiddenDisplay, startXvfb } from "./lib/x-server.mjs";

const DEFAULT_MOBILE_SPEC = "test/e2e/specs/mobile-viewport.e2e.ts";
const cacheDir = path.resolve(".obsidian-cache");
const wdioBin = path.resolve("node_modules/@wdio/cli/bin/wdio.js");
const wdioConfig = process.env.WDIO_CONFIG?.trim() || "./config/wdio.conf.mts";
const driverPorts = driverPortCandidates();
type DriverProcess = ChildProcessByStdio<null, Readable, Readable>;
/** Stopped on every exit, also on Ctrl-C or a timeout of the caller. */
const children: ChildProcess[] = [];

export function resolveRunE2eOptions(argv: string[], env: NodeJS.ProcessEnv = process.env): { wdioArgs: string[]; env: NodeJS.ProcessEnv } {
  const mobile = argv.includes("--mobile");
  const filtered = argv.filter((arg) => arg !== "--mobile");
  if (!mobile) return { wdioArgs: filtered, env };
  const hasSpec = filtered.some((arg) => arg === "--spec" || arg.startsWith("--spec="));
  return {
    wdioArgs: hasSpec ? filtered : ["--spec", DEFAULT_MOBILE_SPEC, ...filtered],
    env: {
      ...env,
      AGENTIC_CHAT_E2E_MOBILE_VIEWPORT: "1",
      AGENTIC_CHAT_E2E_VIEWPORT_WIDTH: env.AGENTIC_CHAT_E2E_VIEWPORT_WIDTH ?? "390",
      AGENTIC_CHAT_E2E_VIEWPORT_HEIGHT: env.AGENTIC_CHAT_E2E_VIEWPORT_HEIGHT ?? "844",
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.on("exit", () => {
    for (const child of children) child.kill();
  });
  process.on("SIGINT", () => process.exit(130));
  process.on("SIGTERM", () => process.exit(143));

  void main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}

async function main(): Promise<void> {
  maybeReexecWithProxySupport();
  const resolved = resolveRunE2eOptions(process.argv.slice(2), process.env);
  process.env = resolved.env;

  const versions = await parseObsidianVersions(e2eObsidianVersions(process.env), { cacheDir });
  if (versions.length !== 1) {
    throw new Error(
      "The fixed-port e2e runner supports one Obsidian version pair at a time. " +
        "Set OBSIDIAN_VERSIONS to a single value, for example latest/latest.",
    );
  }

  const launcher = new ObsidianLauncher({ cacheDir });
  const [appVersion, installerVersionRequest] = versions[0];
  const [, installerVersion] = await launcher.resolveVersion(appVersion, installerVersionRequest);
  const chromedriverPath = await launcher.downloadChromedriver(installerVersion);

  await useHiddenDisplay();
  const driver = await startChromedriver(chromedriverPath);
  children.push(driver.process);
  process.exit(await runWdio(driver.port, resolved.wdioArgs));
}

/** Real Obsidian windows take the focus from the user, so a run gets its own invisible display. */
async function useHiddenDisplay(): Promise<void> {
  if (!needsHiddenDisplay(process.env, process.platform)) return;
  try {
    const { child, display } = await startXvfb();
    children.push(child);
    process.env = displayEnv(process.env, display);
    console.warn(`[e2e] hidden display :${display}; AGENTIC_CHAT_E2E_HEADED=1 shows the window.`);
  } catch (error) {
    console.warn(`[e2e] no hidden display (${error instanceof Error ? error.message : String(error)}); install xvfb, or the windows take the focus.`);
  }
}

function maybeReexecWithProxySupport(): void {
  if (!hasProxyEnv()) return;
  if (process.env.AGENTIC_CHAT_E2E_PROXY_REEXEC === "1") return;
  if (process.execArgv.includes("--use-env-proxy")) return;
  if (!nodeSupportsUseEnvProxy()) return;

  const result = spawnSync(
    process.execPath,
    ["--use-env-proxy", "--dns-result-order=ipv4first", "--import", "tsx", fileURLToPath(import.meta.url), ...process.argv.slice(2)],
    {
      env: { ...process.env, AGENTIC_CHAT_E2E_PROXY_REEXEC: "1" },
      stdio: "inherit",
    },
  );
  process.exit(result.status ?? 1);
}

function hasProxyEnv(): boolean {
  return ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"].some(
    (key) => !!process.env[key],
  );
}

function nodeSupportsUseEnvProxy(): boolean {
  const result = spawnSync(process.execPath, ["--use-env-proxy", "-e", ""], { stdio: "ignore" });
  return result.status === 0;
}

function localDriverEnv(): NodeJS.ProcessEnv {
  const driverEnv: NodeJS.ProcessEnv = {
    ...process.env,
    NO_PROXY: "localhost,127.0.0.1,::1",
    no_proxy: "localhost,127.0.0.1,::1",
    NODE_OPTIONS: "",
  };

  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) {
    delete driverEnv[key];
  }

  return driverEnv;
}

async function startChromedriver(binary: string): Promise<{ process: DriverProcess; port: number }> {
  const failures: string[] = [];

  for (const port of driverPorts) {
    // A busy port may belong to another e2e run. Connecting to it would drive
    // that run's browser, so skip it before we spawn anything.
    if (!(await isPortFree(port))) {
      failures.push(`:${port} busy (another e2e run?)`);
      continue;
    }
    const child = spawn(binary, [`--port=${port}`, "--allowed-origins=*", "--allowed-ips="], {
      env: localDriverEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const output = captureOutput(child);

    try {
      await waitForPort(child, port, output);
      return { process: child, port };
    } catch (error) {
      child.kill();
      failures.push(`:${port} ${error instanceof Error ? error.message : String(error)}\n${output()}`);
    }
  }

  throw new Error(`Could not start chromedriver on any fixed e2e port.\n${failures.join("\n")}`);
}

function captureOutput(child: DriverProcess): () => string {
  let output = "";
  const append = (chunk: Buffer) => {
    const text = chunk.toString();
    output += text;
    if (process.env.WDIO_E2E_DRIVER_LOGS === "1") process.stderr.write(text);
  };
  child.stdout.on("data", append);
  child.stderr.on("data", append);
  return () => output.trim();
}

async function waitForPort(child: DriverProcess, port: number, output: () => string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`exited with code ${child.exitCode}`);
    // Our own driver must say it listens on this port; a bare connect could
    // reach another run's driver that took the port first.
    if (driverStartedOn(output(), port) && (await canConnect(port))) return;
    await sleep(100);
  }
  throw new Error("timed out waiting for driver port");
}

function canConnect(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.end();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
    socket.setTimeout(500, () => {
      socket.destroy();
      resolve(false);
    });
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function runWdio(port: number, wdioArgs: string[]): Promise<number> {
  return new Promise((resolve) => {
    const args = [
      ...(nodeSupportsUseEnvProxy() ? ["--use-env-proxy"] : []),
      "--dns-result-order=ipv4first",
      wdioBin,
      "run",
      wdioConfig,
      ...wdioArgs,
    ];
    const child = spawn(process.execPath, args, {
      env: {
        ...process.env,
        WDIO_EXTERNAL_CHROMEDRIVER_HOST: "127.0.0.1",
        WDIO_EXTERNAL_CHROMEDRIVER_PORT: String(port),
        WDIO_SKIP_DRIVER_SETUP: "1",
      },
      stdio: "inherit",
    });
    children.push(child);
    child.on("exit", (code) => resolve(code ?? 1));
  });
}
