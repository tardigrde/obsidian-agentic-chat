import { mkdir } from "node:fs/promises";
import * as path from "node:path";
import process from "node:process";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import {
  assertDogfoodInvariants,
  generateDogfoodVault,
  writeDogfoodRunReport,
  writeManifest,
} from "./dogfood-core";

const DEFAULT_SPEC = "./test/e2e/dogfood/next-level.dogfood.ts";
const DEFAULT_REPORT_DIR = "logs/dogfood-runs";

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  void main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}

async function main(): Promise<void> {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    process.stdout.write("Usage: npm run verify -- app --dogfood   (or: node --import tsx scripts/run-dogfood-e2e.ts [--run-id <id>] [--run-dir <dir>] [--reuse-bundle])\n");
    return;
  }
  const args = parseArgs(process.argv.slice(2));
  const runId = args["run-id"] ?? timestampRunId();
  const reportDir = path.resolve(args["report-dir"] ?? DEFAULT_REPORT_DIR);
  const runDir = path.resolve(args["run-dir"] ?? path.join(reportDir, runId));
  const vaultPath = path.resolve(args.vault ?? path.join(runDir, "vault"));
  const spec = path.resolve(args.spec ?? DEFAULT_SPEC);

  await mkdir(runDir, { recursive: true });
  const manifest = await generateDogfoodVault({
    vaultPath,
    runId,
    secretText: args.secret,
  });
  const manifestPath = await writeManifest(manifest);

  console.log(`Dogfood run: ${runId}`);
  console.log(`Vault: ${vaultPath}`);
  console.log(`Manifest: ${manifestPath}`);

  const e2eExitCode = await runE2e({
    manifestPath,
    vaultPath,
    spec,
    timeoutMs: args["timeout-ms"],
    turnTimeoutMs: args["turn-timeout-ms"],
    reuseBundle: args["reuse-bundle"] === "true" || process.env.AGENTIC_CHAT_E2E_REUSE_BUNDLE === "1",
  });

  if (e2eExitCode !== 0) process.exit(e2eExitCode);
  if (args["skip-post-invariants"] === "true") {
    console.log("Dogfood post-run synthetic invariant check skipped.");
    return;
  }

  const result = await assertDogfoodInvariants(manifest);
  const reportPath = await writeDogfoodRunReport(result, reportDir);
  console.log(`Dogfood report: ${reportPath}`);
  console.log(`Dogfood invariant status: ${result.ok ? "pass" : "fail"}`);

  if (!result.ok) process.exit(1);
}

/**
 * When a parent lane already built the e2e bundle, invoke `scripts/run-e2e.ts`
 * directly instead of `npm run test:e2e`, whose `pretest:e2e` hook would run a
 * duplicate rebuild.
 */
export function dogfoodE2eSpawn(reuseBundle: boolean): { command: string; args: string[] } {
  return reuseBundle
    ? { command: process.execPath, args: ["--import", "tsx", "scripts/run-e2e.ts"] }
    : { command: npmCommand(), args: ["run", "test:e2e"] };
}

function runE2e(options: {
  manifestPath: string;
  vaultPath: string;
  spec: string;
  timeoutMs?: string;
  turnTimeoutMs?: string;
  reuseBundle: boolean;
}): Promise<number> {
  return new Promise((resolve) => {
    const launch = dogfoodE2eSpawn(options.reuseBundle);
    const child = spawn(launch.command, launch.args, {
      stdio: "inherit",
      detached: process.platform !== "win32",
      env: {
        ...process.env,
        WDIO_CONFIG: "./config/wdio.dogfood.conf.mts",
        TARGET_VAULT: options.vaultPath,
        DOGFOOD_COPY: "false",
        DOGFOOD_SPEC: options.spec,
        DOGFOOD_FIXTURE_MANIFEST: options.manifestPath,
        DOGFOOD_TIMEOUT_MS: options.timeoutMs ?? process.env.DOGFOOD_TIMEOUT_MS ?? "300000",
        DOGFOOD_TURN_TIMEOUT_MS: options.turnTimeoutMs ?? process.env.DOGFOOD_TURN_TIMEOUT_MS ?? "120000",
        NO_PROXY: mergeNoProxy(process.env.NO_PROXY),
      },
    });
    const forward = (signal: NodeJS.Signals): void => {
      if (child.pid && process.platform !== "win32") {
        try {
          process.kill(-child.pid, signal);
          return;
        } catch {
          // Process group already exited.
        }
      }
      child.kill(signal);
    };
    const onSigint = (): void => forward("SIGINT");
    const onSigterm = (): void => forward("SIGTERM");
    process.once("SIGINT", onSigint);
    process.once("SIGTERM", onSigterm);
    child.on("exit", (code) => {
      process.off("SIGINT", onSigint);
      process.off("SIGTERM", onSigterm);
      resolve(code ?? 1);
    });
  });
}

function parseArgs(argv: string[]): Record<string, string> {
  const parsed: Record<string, string> = {};
  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index];
    if (!raw.startsWith("--")) throw new Error(`Unexpected argument: ${raw}`);
    const key = raw.slice(2);
    if (key === "skip-post-invariants" || key === "reuse-bundle") {
      parsed[key] = "true";
      continue;
    }
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for --${key}`);
    parsed[key] = value;
    index += 1;
  }
  return parsed;
}

function npmCommand(): string {
  return process.platform === "win32" ? "npm.cmd" : "npm";
}

function mergeNoProxy(current: string | undefined): string {
  const required = ["localhost", "127.0.0.1", "::1"];
  const values = new Set((current ?? "").split(",").map((value) => value.trim()).filter(Boolean));
  for (const value of required) values.add(value);
  return [...values].join(",");
}

function timestampRunId(): string {
  return `dogfood-${new Date().toISOString().replace(/[:.]/g, "-")}`;
}
