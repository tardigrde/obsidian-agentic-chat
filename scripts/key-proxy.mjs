#!/usr/bin/env node
/* eslint-disable no-console -- CLI prints the listening port only. */
/**
 * The key proxy for the CI reviewer (Factory v3, plan 4.4). The reviewer agent runs
 * commands from the PR, so it must never hold the real model key. This process
 * holds the key and forwards model calls; the agent gets the proxy URL and a
 * one-run token that is useless after the job.
 *
 *   printf '{"key":"…","token":"…"}\n' | node scripts/key-proxy.mjs --port-file <file> [--upstream <url>] [--ttl <seconds>]
 *
 * It listens on 127.0.0.1 only, answers only `Bearer <token>`, forwards only the
 * two model calls (`POST /v1/chat/completions`, `POST /v1/responses`), and exits
 * after `--ttl` seconds (default 3600). It never prints the key.
 */
import { timingSafeEqual } from "node:crypto";
import { writeFileSync } from "node:fs";
import http from "node:http";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";

export const DEFAULT_UPSTREAM = "https://opencode.ai/inference/go/openai/v1";
/** The two model calls: the request path, and the fixed upstream path it maps to. */
const UPSTREAM_PATH = new Map([
  ["/v1/chat/completions", "/chat/completions"],
  ["/v1/responses", "/responses"],
]);
export const ALLOWED_PATHS = new Set(UPSTREAM_PATH.keys());
const DROP_REQUEST = new Set(["host", "authorization", "content-length", "connection", "accept-encoding", "transfer-encoding"]);
const DROP_RESPONSE = new Set(["content-encoding", "content-length", "transfer-encoding", "connection"]);

function tokenMatches(header, token) {
  const expected = Buffer.from(`Bearer ${token}`);
  const actual = Buffer.from(String(header ?? ""));
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** @returns {http.Server} a server that is not listening yet. */
export function createKeyProxy({ key, token, upstream = DEFAULT_UPSTREAM, fetchImpl = fetch }) {
  if (!key || !token) throw new Error("key and token are required");
  // Loopback only (127.0.0.1); the call to the model API below is https.
  return http.createServer(async (req, res) => { // NOSONAR:S5332 -- loopback listener, no TLS needed.
    const fail = (status, message) => {
      res.statusCode = status;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: message }));
    };
    try {
      if (!tokenMatches(req.headers.authorization, token)) return fail(401, "bad token");
      const path = new URL(req.url ?? "/", "http://proxy").pathname;
      const target = UPSTREAM_PATH.get(path);
      if (req.method !== "POST" || target === undefined) return fail(403, "path not allowed");
      const headers = {};
      for (const [name, value] of Object.entries(req.headers)) {
        if (!DROP_REQUEST.has(name) && typeof value === "string") headers[name] = value;
      }
      headers.authorization = `Bearer ${key}`;
      const response = await fetchImpl(`${upstream}${target}`, {
        method: "POST",
        headers,
        body: Readable.toWeb(req),
        duplex: "half",
      });
      res.statusCode = response.status;
      for (const [name, value] of response.headers) if (!DROP_RESPONSE.has(name)) res.setHeader(name, value);
      if (!response.body) return res.end();
      Readable.fromWeb(response.body).on("error", () => res.destroy()).pipe(res);
    } catch {
      // Never echo the error text: it can contain the upstream URL or a header.
      if (!res.headersSent) fail(502, "upstream failed");
      else res.destroy();
    }
  });
}

function option(args, name, fallback) {
  const index = args.indexOf(name);
  return index === -1 ? fallback : args[index + 1];
}

async function readStdin() {
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

async function main(args) {
  const portFile = option(args, "--port-file");
  if (!portFile) throw new Error("--port-file is required");
  const { key, token } = JSON.parse((await readStdin()).split("\n")[0] ?? "");
  const server = createKeyProxy({ key, token, upstream: option(args, "--upstream", DEFAULT_UPSTREAM) });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  writeFileSync(portFile, `${port}\n`, { mode: 0o644 });
  console.log(`key-proxy: listening on 127.0.0.1:${port}`);
  setTimeout(() => process.exit(0), Number(option(args, "--ttl", 3600)) * 1000).unref();
  for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => process.exit(0));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`key-proxy: ${error instanceof Error ? error.message.replaceAll(/"key":"[^"]*"/g, '"key":"…"') : "failed"}`);
    process.exit(1);
  });
}
