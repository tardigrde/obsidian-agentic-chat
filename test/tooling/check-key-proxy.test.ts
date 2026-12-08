import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { ALLOWED_PATHS, createKeyProxy } from "../../scripts/key-proxy.mjs";

const KEY = "sk-real-key-value";
const TOKEN = "one-run-token";
const servers: http.Server[] = [];

async function listen(server: http.Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** A fake model API that records what the proxy sent it. */
async function upstream() {
  const seen: Array<{ url: string; auth: string | undefined; body: string }> = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      seen.push({ url: req.url ?? "", auth: req.headers.authorization, body });
      res.setHeader("content-type", "text/event-stream");
      res.write("data: one\n\n");
      setTimeout(() => res.end("data: two\n\n"), 10);
    });
  });
  return { url: await listen(server), seen };
}

afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

const call = (base: string, path: string, init: RequestInit = {}) => fetch(`${base}${path}`, { method: "POST", body: "{}", ...init });

describe("key proxy", () => {
  it("swaps the one-run token for the real key and streams the answer back", async () => {
    const api = await upstream();
    const proxy = await listen(createKeyProxy({ key: KEY, token: TOKEN, upstream: `${api.url}/openai/v1` }));
    const response = await call(proxy, "/v1/chat/completions", {
      headers: { authorization: `Bearer ${TOKEN}`, "x-opencode-session": "s1" },
      body: '{"model":"m"}',
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("data: one\n\ndata: two\n\n");
    expect(api.seen).toEqual([{ url: "/openai/v1/chat/completions", auth: `Bearer ${KEY}`, body: '{"model":"m"}' }]);
  });

  it("never sends the real key to the caller", async () => {
    const api = await upstream();
    const proxy = await listen(createKeyProxy({ key: KEY, token: TOKEN, upstream: api.url }));
    for (const init of [{}, { headers: { authorization: "Bearer wrong" } }, { headers: { authorization: `Bearer ${TOKEN}` } }]) {
      const response = await call(proxy, "/v1/responses", init);
      const text = await response.text();
      expect(text).not.toContain(KEY);
      expect(JSON.stringify([...response.headers])).not.toContain(KEY);
    }
  });

  it("refuses a missing or wrong token and forwards nothing", async () => {
    const api = await upstream();
    const proxy = await listen(createKeyProxy({ key: KEY, token: TOKEN, upstream: api.url }));
    expect((await call(proxy, "/v1/responses")).status).toBe(401);
    expect((await call(proxy, "/v1/responses", { headers: { authorization: "Bearer nope" } })).status).toBe(401);
    expect((await call(proxy, "/v1/responses", { headers: { authorization: `Bearer ${TOKEN}x` } })).status).toBe(401);
    expect(api.seen).toEqual([]);
  });

  it("forwards only the model calls", async () => {
    const api = await upstream();
    const proxy = await listen(createKeyProxy({ key: KEY, token: TOKEN, upstream: api.url }));
    const headers = { authorization: `Bearer ${TOKEN}` };
    expect([...ALLOWED_PATHS].sort()).toEqual(["/v1/chat/completions", "/v1/responses"]);
    expect((await call(proxy, "/v1/models", { headers })).status).toBe(403);
    expect((await call(proxy, "/v1/chat/completions", { headers, method: "GET", body: undefined })).status).toBe(403);
    expect((await call(proxy, "/v1/../admin", { headers })).status).toBe(403);
    expect(api.seen).toEqual([]);
  });

  it("answers 502 without any detail when the upstream is down", async () => {
    const proxy = await listen(createKeyProxy({ key: KEY, token: TOKEN, upstream: "http://127.0.0.1:1" }));
    const response = await call(proxy, "/v1/responses", { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(response.status).toBe(502);
    const text = await response.text();
    expect(text).not.toContain(KEY);
    expect(text).not.toContain("127.0.0.1");
  });

  it("needs a key and a token", () => {
    expect(() => createKeyProxy({ key: "", token: TOKEN })).toThrow();
    expect(() => createKeyProxy({ key: KEY, token: "" })).toThrow();
  });
});
