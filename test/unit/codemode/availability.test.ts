import { describe, expect, it } from "vitest";
import { codemodeAvailability, missingEngineGlobals } from "../../../src/codemode/availability";

function browserLike(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    Worker: function Worker() {},
    Blob: function Blob() {},
    URL: { createObjectURL: () => "blob:x" },
    Promise: { withResolvers: () => ({}) },
    crypto: { randomUUID: () => "id" },
    performance: { now: () => 0 },
    setTimeout: () => 0,
    TextEncoder: function TextEncoder() {},
    TextDecoder: function TextDecoder() {},
    structuredClone: () => null,
    isSecureContext: true,
    ...overrides,
  };
}

describe("codemode availability", () => {
  it("is available where a worker and every engine global exist", () => {
    expect(codemodeAvailability(browserLike())).toEqual({ available: true });
  });

  it.each([
    ["no Worker", { Worker: undefined }, "this app has no Web Worker."],
    ["no Blob URLs", { URL: {} }, "this app cannot start a worker from plugin code."],
    ["no Promise.withResolvers", { Promise: {} }, "this app lacks Promise.withResolvers."],
    ["no crypto.randomUUID", { crypto: {} }, "this app lacks crypto.randomUUID."],
    ["not a secure context", { isSecureContext: false }, "this app lacks a secure context."],
  ])("is unavailable with %s, and says why", (_name, overrides, reason) => {
    expect(codemodeAvailability(browserLike(overrides))).toEqual({ available: false, reason });
  });

  it("lists every missing global", () => {
    expect(missingEngineGlobals({})).toEqual([
      "Promise.withResolvers",
      "crypto.randomUUID",
      "performance.now",
      "setTimeout",
      "TextEncoder",
      "TextDecoder",
      "structuredClone",
      "a secure context",
    ]);
  });
});
