#!/usr/bin/env node
/**
 * Record real OpenRouter answers for the fake gateway (plan B2, owner
 * 2026-12-07: "OpenRouter (my key)").
 *
 *   node scripts/record-gateway.mjs --env-file .env
 *
 * Sends three short requests to a cheap model (a few cents): a stream with
 * usage, one JSON answer, and one JSON tool call. Writes each answer, as
 * received, to test/fixtures/gateway/openrouter-<name>.json with the
 * generation ids replaced. test/acceptance/provider-contract.test.ts replays them, so the
 * fake gateway is checked against what a real gateway sends. The key is read
 * from AGENTIC_CHAT_API_KEY and never written or printed.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { loadEnvFileFromArgs } from "./live-env.mjs";

loadEnvFileFromArgs();
const key = process.env.AGENTIC_CHAT_API_KEY?.trim();
if (!key) {
  console.error("record-gateway: set AGENTIC_CHAT_API_KEY or pass --env-file <file>");
  process.exit(2);
}

const MODEL = "deepseek/deepseek-v4.1-flash";
const OUT = path.join("test", "fixtures", "gateway");
const weather = {
  type: "function",
  function: {
    name: "current_time",
    description: "The current time in a timezone.",
    parameters: { type: "object", properties: { timezone: { type: "string" } }, required: ["timezone"] },
  },
};

const CASES = [
  {
    name: "stream-text",
    body: { stream: true, stream_options: { include_usage: true }, messages: [{ role: "user", content: "Reply with exactly: Hello from the wire." }] },
  },
  { name: "json-text", body: { stream: false, messages: [{ role: "user", content: "Reply with exactly: Hello from the wire." }] } },
  {
    name: "json-tool-call",
    body: {
      stream: false,
      tools: [weather],
      tool_choice: { type: "function", function: { name: "current_time" } },
      messages: [{ role: "user", content: "What time is it in UTC? Use the tool." }],
    },
  },
];

/** Generation ids identify a request on the account: replace them. */
function redact(text) {
  return text.replace(/gen-[0-9]+-[A-Za-z0-9]+/g, "gen-recorded");
}

mkdirSync(OUT, { recursive: true });
for (const recording of CASES) {
  const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "x-title": "agentic-chat recordings" },
    body: JSON.stringify({ model: MODEL, max_tokens: 64, ...recording.body }),
  });
  const text = redact(await response.text());
  const file = path.join(OUT, `openrouter-${recording.name}.json`);
  const fixture = {
    recorded: new Date().toISOString().slice(0, 10),
    model: MODEL,
    request: recording.body,
    status: response.status,
    contentType: response.headers.get("content-type") ?? "",
    body: text,
  };
  writeFileSync(file, `${JSON.stringify(fixture, null, 2)}\n`);
  console.log(`${file}: HTTP ${response.status}, ${text.length} chars`);
}
