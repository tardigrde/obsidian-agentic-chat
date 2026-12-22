/**
 * The official filesystem MCP server (`@modelcontextprotocol/server-filesystem`)
 * for eval cases with `seed.external`: one process per shard, read-only, over
 * Streamable HTTP on loopback, on a temp folder outside the vault. The spec
 * replaces the folder content before each run.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";

export interface FilesystemMcpServer {
  url: string;
  /** The folder the server may read; it is removed on close. */
  root: string;
  close(): Promise<void>;
}

const START_TIMEOUT_MS = 15_000;
const STOP_TIMEOUT_MS = 5_000;
/** The server prints this to stderr when it listens, with the URL it bound. */
const READY_LINE = /running on Streamable HTTP at (http:\/\/\S+)/;

/** Wait for the ready line and return its URL. With PORT=0 the OS picks the port and holds it. */
function waitForReady(child: ChildProcess): Promise<string> {
  return new Promise((done, fail) => {
    let output = "";
    const timer = setTimeout(() => fail(new Error(`filesystem MCP server did not start in ${START_TIMEOUT_MS} ms:\n${output}`)), START_TIMEOUT_MS);
    child.stderr?.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
      const url = READY_LINE.exec(output)?.[1];
      if (url) {
        clearTimeout(timer);
        done(url);
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      fail(new Error(`filesystem MCP server exited with code ${String(code)}:\n${output}`));
    });
  });
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), STOP_TIMEOUT_MS);
  await exited;
  clearTimeout(timer);
}

export async function startFilesystemMcpServer(): Promise<FilesystemMcpServer> {
  const root = await mkdtemp(join(tmpdir(), "agentic-eval-files-"));
  const entry = createRequire(import.meta.url).resolve("@modelcontextprotocol/server-filesystem/dist/index.js");
  const child = spawn(process.execPath, [entry, "--transport", "streamable-http", "--read-only", root], {
    env: { ...process.env, HOST: "127.0.0.1", PORT: "0" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let url: string;
  try {
    url = await waitForReady(child);
  } catch (error) {
    await stop(child);
    await rm(root, { recursive: true, force: true });
    throw error;
  }
  return {
    url,
    root,
    close: async () => {
      await stop(child);
      await rm(root, { recursive: true, force: true });
    },
  };
}

/** Make `root` hold exactly `files` (folder-relative path to text). */
export async function writeExternalFiles(root: string, files: Readonly<Record<string, string>>): Promise<void> {
  for (const name of await readdir(root)) await rm(join(root, name), { recursive: true, force: true });
  for (const [path, text] of Object.entries(files)) {
    const target = resolve(root, path);
    if (!target.startsWith(root + sep)) throw new Error(`external file ${path} is outside ${root}`);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, text, "utf8");
  }
}
