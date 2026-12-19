import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createProxiedBinaryFetcher, createProxiedFetcher } from "../../../src/mcp/fetcher";
import type { WebBinaryFetcher, WebFetcher } from "../../../src/tools/web-fetch";
import * as pricingCache from "../../../src/llm/pricing-cache";
import { FakeAdapter } from "../../support/fake-adapter";

class MockSocket extends EventEmitter {
  writes: string[] = [];
  destroyed = false;
  onWrite?: (data: string, socket: MockSocket) => void;

  write(data: string): void {
    this.writes.push(data);
    this.onWrite?.(data, this);
  }

  destroy(): void {
    this.destroyed = true;
  }
}

function installHttpProxy(answer = "OK", body = "binary-body") {
  const proxySocket = new MockSocket();
  proxySocket.onWrite = (data, socket) => {
    if (!data.includes("HTTP/1.1")) return;
    const payload = Buffer.from(`HTTP/1.1 ${answer}\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
    setTimeout(() => {
      socket.emit("data", payload);
      socket.emit("end");
    }, 0);
  };
  const net = {
    connect: () => {
      setTimeout(() => proxySocket.emit("connect"), 0);
      return proxySocket;
    },
  };
  const holder = window as unknown as { require?: (name: string) => unknown };
  const previous = holder.require;
  holder.require = (name: string) => {
    if (name === "net") return net;
    if (name === "tls") return { connect: () => new MockSocket() };
    throw new Error(`unexpected module ${name}`);
  };
  return {
    proxySocket,
    restore: () => {
      if (previous) holder.require = previous;
      else delete holder.require;
    },
  };
}

afterEach(() => {
  delete (window as unknown as { require?: unknown }).require;
});

describe("A09-M9 all outbound calls through the proxy", () => {
  it("sends plain HTTP fetch_url requests through the HTTP proxy in absolute form", async () => {
    const harness = installHttpProxy("200 OK", "page");
    const fallback = vi.fn<WebFetcher>(async () => ({ status: 599, text: "direct", headers: {} }));
    const fetcher = createProxiedFetcher({ proxyUrl: "http://192.0.2.10:3128", noProxy: "" }, fallback);
    const response = await fetcher({ url: "http://plain.example.com/page", method: "GET", headers: { Accept: "text/plain" } });
    expect(response).toMatchObject({ status: 200, text: "page" });
    expect(fallback).not.toHaveBeenCalled();
    const written = harness.proxySocket.writes.join("");
    expect(written).toContain("GET http://plain.example.com/page HTTP/1.1");
    expect(written).toContain("Host: plain.example.com");
    harness.restore();
  });

  it("pricing catalog refresh uses the configured network proxy", async () => {
    const proxySocket = new MockSocket();
    const secureSocket = new MockSocket();
    proxySocket.onWrite = (data, socket) => {
      if (!data.includes("CONNECT")) return;
      setTimeout(() => socket.emit("data", Buffer.from("HTTP/1.1 200 Connection established\r\n\r\n")), 0);
    };
    const catalog = JSON.stringify({
      data: [
        {
          id: "acme/model",
          name: "Acme",
          context_length: 1000,
          architecture: { input_modalities: ["text"] },
          pricing: { prompt: "0.000001", completion: "0.000002" },
          supported_parameters: ["tools"],
        },
      ],
    });
    secureSocket.onWrite = (_data, socket) => {
      const payload = Buffer.from(
        `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(catalog)}\r\n\r\n${catalog}`,
      );
      setTimeout(() => {
        socket.emit("data", payload);
        socket.emit("end");
      }, 0);
    };
    const holder = window as unknown as { require?: (name: string) => unknown };
    const previous = holder.require;
    holder.require = (name: string) => {
      if (name === "net") {
        return {
          connect: () => {
            setTimeout(() => proxySocket.emit("connect"), 0);
            return proxySocket;
          },
        };
      }
      if (name === "tls") {
        return {
          connect: () => {
            setTimeout(() => secureSocket.emit("secureConnect"), 0);
            return secureSocket;
          },
        };
      }
      throw new Error(`unexpected module ${name}`);
    };
    const adapter = new FakeAdapter();
    await adapter.mkdir(".obsidian/plugins/agentic-chat");
    pricingCache.clearPricingCacheForTests();
    try {
      pricingCache.initPricingCache(
        { vault: { adapter: adapter.asDataAdapter(), configDir: ".obsidian" }, workspace: {} } as never,
        { manifest: { dir: ".obsidian/plugins/agentic-chat", id: "agentic-chat" } } as never,
        () => createProxiedFetcher({ proxyUrl: "http://192.0.2.10:3128", noProxy: "" }),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
      await pricingCache.waitForCatalogFetchForTests();
      expect(pricingCache.modelCatalogStatus().models).toBe(1);
      expect(proxySocket.writes.join("")).toContain("CONNECT openrouter.ai:443 HTTP/1.1");
      expect(secureSocket.writes.join("")).toContain("GET /api/v1/models HTTP/1.1");
    } finally {
      pricingCache.clearPricingCacheForTests();
      if (previous) holder.require = previous;
      else delete holder.require;
    }
  });

  it("downloads binary bytes through the same proxy", async () => {
    const harness = installHttpProxy("200 OK", "PDFBYTES");
    const fallback = vi.fn<WebBinaryFetcher>(async () => ({ status: 599, bytes: new ArrayBuffer(0), headers: {} }));
    const fetcher = createProxiedBinaryFetcher({ proxyUrl: "http://192.0.2.10:3128", noProxy: "" }, fallback);
    const response = await fetcher({ url: "http://files.example.com/a.pdf", method: "GET" });
    expect(fallback).not.toHaveBeenCalled();
    expect(response.status).toBe(200);
    expect(new TextDecoder().decode(response.bytes)).toBe("PDFBYTES");
    expect(harness.proxySocket.writes.join("")).toContain("GET http://files.example.com/a.pdf HTTP/1.1");
    harness.restore();
  });
});
