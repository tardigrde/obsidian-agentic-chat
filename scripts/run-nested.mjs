#!/usr/bin/env node
/* eslint-disable no-console -- CLI prints usage and the display it picked. */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { displayEnv, startXServer, startXvfb } from "./lib/x-server.mjs";

/**
 * Run an Obsidian command on a nested Xephyr display, to watch it.
 *
 * The e2e, eval, and dogfood lanes run on a hidden display by default
 * (scripts/run-e2e.ts). Xephyr is a second X server in a normal window: you see
 * the run, and only the Xephyr window itself can take the focus, once.
 * `--hidden` uses Xvfb instead, for a tree whose runner has no hidden default.
 *
 *   npm run nested -- npm run verify -- app test/e2e/specs/smoke.e2e.ts
 *   npm run nested -- npm run eval:tool-use -- --suite ... --runs 3 --env-file .env
 *
 * `--display :1` reuses an Xephyr that is already running. `--screen WxH`
 * changes the nested screen size (default 1440x1000).
 */

const DEFAULT_SCREEN = "1440x1000";
const DEFAULT_TITLE = "agentic-chat e2e";

export function displaySocket(displayNumber) {
  return `/tmp/.X11-unix/X${displayNumber}`;
}

/** Pure parser, so the CLI shape is testable without an X server. */
export function parseArgs(argv) {
  const args = {
    screen: DEFAULT_SCREEN,
    title: DEFAULT_TITLE,
    display: undefined,
    hidden: false,
    command: [],
    help: false,
  };
  const rest = argv[0] === "--" ? argv.slice(1) : argv;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === "--") {
      args.command = rest.slice(index + 1);
      break;
    }
    if (arg === "--help" || arg === "-h") {
      args.help = true;
      continue;
    }
    if (arg === "--hidden") {
      args.hidden = true;
      continue;
    }
    if (isOption(arg)) {
      const value = rest[index + 1];
      if (!value || value.startsWith("--")) throw new Error(`${arg} needs a value`);
      applyOption(args, arg, value);
      index += 1;
      continue;
    }
    args.command = rest.slice(index);
    break;
  }
  return args;
}

function isOption(arg) {
  return arg === "--screen" || arg === "--title" || arg === "--display";
}

function applyOption(args, arg, value) {
  if (arg === "--screen") args.screen = value;
  else if (arg === "--title") args.title = value;
  else args.display = normalizeDisplay(value);
}

/** Accept ":1" or "1" and return 1. */
export function normalizeDisplay(value) {
  const match = /^:?(\d+)$/.exec(value.trim());
  if (!match) throw new Error(`--display must look like :1 or 1, got ${value}`);
  return Number(match[1]);
}

/**
 * Start Xephyr, or Xvfb with `--hidden`. With `--display`, only check that the
 * server is already there; the caller owns its lifetime.
 */
async function startServer(args) {
  if (args.display !== undefined) {
    if (!existsSync(displaySocket(args.display))) {
      throw new Error(`No X server on :${args.display}. Start Xephyr first or drop --display.`);
    }
    return { child: undefined, display: args.display };
  }
  try {
    if (args.hidden) return await startXvfb();
    return await startXServer("Xephyr", ["-screen", args.screen, "-ac", "-noreset", "-title", args.title]);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    throw new Error(args.hidden ? "Xvfb is not on PATH. Install xvfb." : "Xephyr is not on PATH. Install xserver-xephyr.", { cause: error });
  }
}

function usage() {
  return [
    "Usage: npm run nested -- [--screen WxH] [--title text] [--display :N] [--hidden] -- <command...>",
    "",
    "Examples:",
    "  npm run nested -- npm run verify -- app test/e2e/specs/smoke.e2e.ts",
    "  npm run nested -- npm run eval:tool-use -- --suite test/evals/tool-use/core.eval.json --runs 3 --env-file .env",
    "  npm run nested -- --screen 390x844 -- npm run verify -- app test/e2e/specs/mobile-viewport.e2e.ts",
    "",
    "Without --display, Xephyr picks a free display and the wrapper stops it when",
    "the command exits. With --display, the wrapper reuses that server and leaves",
    "its lifetime to you.",
  ].join("\n");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || args.command.length === 0) {
    console.log(usage());
    process.exitCode = args.help ? 0 : 1;
    return;
  }
  if (process.platform !== "linux") {
    throw new Error("The nested display helper is Linux-only.");
  }

  const { child: server, display } = await startServer(args);
  console.log(
    server
      ? `[nested] ${args.hidden ? "hidden display" : `Xephyr (${args.screen})`} :${display}; the host display keeps focus.`
      : `[nested] reusing display :${display}.`,
  );

  let commandChild;
  const stopServer = () => {
    if (server && !server.killed) server.kill("SIGTERM");
  };
  const onSignal = (signal) => {
    commandChild?.kill(signal);
    stopServer();
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.on("exit", stopServer);
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  try {
    const [command, ...commandArgs] = args.command;
    commandChild = spawn(command, commandArgs, {
      stdio: "inherit",
      env: displayEnv(process.env, display),
    });
    const code = await new Promise((resolve) => {
      commandChild.on("error", (error) => {
        console.error(`[nested] could not start ${command}: ${error.message}`);
        resolve(1);
      });
      commandChild.on("exit", (exitCode, signal) => resolve(exitCode ?? (signal ? 1 : 0)));
    });
    process.exitCode = code;
  } finally {
    stopServer();
    process.removeListener("exit", stopServer);
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    await main();
  } catch (error) {
    console.error(`[nested] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
