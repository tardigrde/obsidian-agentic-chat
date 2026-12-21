import { createServer, type Server } from "node:http";

/**
 * A minimal MCP server over HTTP on a free loopback port: initialize, one tool
 * ("echo") in tools/list, and nothing else. Specs and scenarios that need a
 * real server to connect to share it.
 */
export function startMcpStub(): Promise<{ server: Server; url: string }> {
  const server = createServer((request, response) => {
    if (request.method !== "POST") {
      response.writeHead(405);
      response.end();
      return;
    }
    let body = "";
    request.on("data", (chunk: Buffer) => {
      body += chunk.toString("utf8");
    });
    request.on("end", () => {
      let message: { id?: number | string; method?: string };
      try {
        message = JSON.parse(body) as { id?: number | string; method?: string };
      } catch {
        response.writeHead(400);
        response.end();
        return;
      }
      if (message.method === "notifications/initialized") {
        response.writeHead(202);
        response.end();
        return;
      }
      const result =
        message.method === "initialize"
          ? {
              protocolVersion: "2025-11-25",
              serverInfo: { name: "e2e-mcp", version: "1.0.0" },
              capabilities: { tools: {} },
            }
          : message.method === "tools/list"
            ? {
                tools: [
                  {
                    name: "echo",
                    title: "Echo",
                    description: "Echo text back",
                    inputSchema: { type: "object", properties: { text: { type: "string" } } },
                  },
                ],
              }
            : {};
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("MCP stub did not bind");
      resolve({ server, url: `http://127.0.0.1:${address.port}/mcp` });
    });
  });
}

/** Stop the stub and wait until its port is free. */
export function stopMcpStub(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}
