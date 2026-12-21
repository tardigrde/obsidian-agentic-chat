import { afterEach, describe, expect, it } from "vitest";
import { Platform } from "obsidian";
import { createProxiedBinaryFetcher, createProxiedFetcher } from "../../../src/mcp/fetcher";

const originalRequire = (globalThis as { require?: unknown }).require;
const platform = Platform as { isMobile: boolean; isMobileApp: boolean };
const originalIsMobile = platform.isMobile;
const originalIsMobileApp = platform.isMobileApp;

afterEach(() => {
  (globalThis as { require?: unknown }).require = originalRequire;
  platform.isMobile = originalIsMobile;
  platform.isMobileApp = originalIsMobileApp;
});

describe("a proxy URL on a phone", () => {
  it("uses the fallback fetchers: there is no Node networking to reach the proxy", async () => {
    // A phone has no Node modules: loading one throws.
    (globalThis as { require?: (moduleName: string) => unknown }).require = (moduleName: string) => {
      throw new Error(`Cannot find module '${moduleName}'`);
    };
    platform.isMobileApp = true;
    const settings = { proxyUrl: "http://proxy.example.com:3128", noProxy: "" };

    const fetcher = createProxiedFetcher(settings, async () => ({ status: 599, text: "fallback", headers: {} }));
    const response = await fetcher({ url: "https://api.example.com/v1/chat/completions", method: "POST", headers: {}, body: "{}" });
    expect(response).toMatchObject({ status: 599, text: "fallback" });

    const binary = createProxiedBinaryFetcher(settings, async () => ({ status: 598, bytes: new ArrayBuffer(0), headers: {} }));
    const downloaded = await binary({ url: "https://api.example.com/file", headers: {} });
    expect(downloaded.status).toBe(598);
  });

  it("keeps the proxy on a desktop with the mobile layout: only the mobile app has no Node networking", async () => {
    (globalThis as { require?: (moduleName: string) => unknown }).require = (moduleName: string) => {
      throw new Error(`Cannot find module '${moduleName}'`);
    };
    // Obsidian's "emulate mobile" sets isMobile on a desktop app; isMobileApp stays false.
    platform.isMobile = true;
    platform.isMobileApp = false;

    const fetcher = createProxiedFetcher({ proxyUrl: "http://proxy.example.com:3128", noProxy: "" }, async () => ({ status: 599, text: "fallback", headers: {} }));
    const response = await fetcher({ url: "https://api.example.com/v1/chat/completions", method: "POST", headers: {}, body: "{}" });

    expect(response.text).not.toBe("fallback");
  });
});
