/**
 * A local pass-through to the plugin's provider that fails on request, so a
 * chaos run can reach the error paths (H9). It stores and logs no key.
 * The last user message picks the fault; see `FAULT_WORDS`.
 */
import http from "node:http";
import https from "node:https";

export const FAULT_WORDS = "FAIL503 (always 503), FLAKY503 (503 once, then passes), FAIL429 (rate limit), BADKEY (401), FAILNET (the connection drops)";

export type Fault = { status: number } | "drop" | undefined;

function lastUserText(body: string): string {
  try {
    const parsed = JSON.parse(body) as { input?: unknown; messages?: unknown };
    const items = (parsed.input ?? parsed.messages) as Array<{ role?: string; content?: unknown }>;
    return JSON.stringify(items.filter((item) => item.role === "user").at(-1)?.content ?? "");
  } catch {
    return "";
  }
}

export function faultFor(body: string, flaked: Set<string>): Fault {
  const text = lastUserText(body);
  if (text.includes("FAILNET")) return "drop";
  if (text.includes("BADKEY")) return { status: 401 };
  if (text.includes("FAIL429")) return { status: 429 };
  if (text.includes("FAIL503")) return { status: 503 };
  if (text.includes("FLAKY503") && !flaked.has(text)) {
    flaked.add(text);
    return { status: 503 };
  }
  return undefined;
}

/** The path to forward: the request path plus the upstream base URL's own query (an `?api-version=` or a token), unless the request sets that name. */
export function forwardPath(requestUrl: string, upstreamSearch: string): string {
  if (!upstreamSearch) return requestUrl;
  const [path, query = ""] = requestUrl.split("?", 2);
  const merged = new URLSearchParams(query);
  for (const [name, value] of new URLSearchParams(upstreamSearch)) if (!merged.has(name)) merged.set(name, value);
  return `${path}?${merged.toString()}`;
}

const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "*" };

/** Returns the base URL to give the plugin instead of `upstream`, and a way to stop. */
export async function startFaultProxy(upstream: string): Promise<{ baseUrl: string; close: () => void }> {
  const target = new URL(upstream);
  const transport = target.protocol === "http:" ? http : https;
  const flaked = new Set<string>();
  const server = http.createServer((req, res) => {
    if (req.method === "OPTIONS") return void res.writeHead(204, CORS).end();
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const fault = faultFor(body.toString(), flaked);
      if (fault === "drop") return void res.destroy();
      if (fault) {
        const headers = { ...CORS, "content-type": "application/json", "retry-after": "2" };
        return void res.writeHead(fault.status, headers).end(JSON.stringify({ error: { message: "injected by the chaos harness" } }));
      }
      const headers: http.OutgoingHttpHeaders = { ...req.headers, host: target.host, "content-length": body.length };
      delete headers.origin;
      delete headers.referer;
      delete headers["accept-encoding"];
      const forward = transport.request(
        { hostname: target.hostname, port: target.port, path: forwardPath(req.url ?? "/", target.search), method: req.method, headers },
        (reply) => {
          res.writeHead(reply.statusCode ?? 502, { ...reply.headers, ...CORS });
          reply.pipe(res);
        },
      );
      forward.on("error", () => {
        if (!res.headersSent) res.writeHead(502, CORS);
        res.end();
      });
      res.on("close", () => forward.destroy());
      forward.end(body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${port}${target.pathname.replace(/\/$/, "")}`,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}
