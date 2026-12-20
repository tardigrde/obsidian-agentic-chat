import { describe, expect, it } from "vitest";
import { isHostAllowedByAllowlist } from "../../../src/tools/web-allowlist";
import { shouldProxyMcpRequest } from "../../../src/mcp/fetcher";

describe("M23 trailing-dot host names", () => {
  it("matches an allowlisted host written with a trailing dot", () => {
    expect(isHostAllowedByAllowlist("example.com.", "example.com")).toBe(true);
    expect(isHostAllowedByAllowlist("sub.example.com.", "example.com")).toBe(true);
  });

  it("bypasses the proxy for localhost. under the default no-proxy list", () => {
    expect(shouldProxyMcpRequest("https://localhost./rpc", "http://proxy.example:3128", "localhost,127.0.0.1,::1")).toBe(false);
  });
});
