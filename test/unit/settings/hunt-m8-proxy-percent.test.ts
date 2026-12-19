import { describe, expect, it } from "vitest";
import { validateProxyUrl } from "../../../src/settings-validation";

describe("M8 proxy password with raw %", () => {
  it("refuses a malformed percent escape in proxy userinfo at entry", () => {
    expect(validateProxyUrl("http://user:100%secure@proxy.example:3128").ok).toBe(false);
  });

  it("accepts a correctly encoded percent escape", () => {
    expect(validateProxyUrl("http://user:100%25secure@proxy.example:3128")).toEqual({ ok: true });
  });
});
