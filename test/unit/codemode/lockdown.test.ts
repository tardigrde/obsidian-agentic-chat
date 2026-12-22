import { describe, expect, it } from "vitest";
import { missingEngineGlobals } from "../../../src/codemode/availability";
import { DROPPED_GLOBALS, dropAmbientAuthority } from "../../../src/codemode/worker/lockdown";

describe("worker lockdown", () => {
  it("drops the network and storage globals from the scope and its prototypes", () => {
    // In a real worker fetch and indexedDB are on WorkerGlobalScope.prototype, WebSocket on the scope itself.
    const proto = Object.create(Object.prototype, {
      fetch: { value: () => "network", configurable: true },
      indexedDB: { get: () => "storage", configurable: true },
    }) as object;
    const scope = Object.create(proto, { WebSocket: { value: class {}, configurable: true }, fetch: { value: () => "own", configurable: true } }) as object;
    dropAmbientAuthority(scope);
    expect(DROPPED_GLOBALS.filter((name) => name in scope || name in proto)).toEqual([]);
  });

  it("keeps every global the engine needs", () => {
    const scope = { ...Object.fromEntries(DROPPED_GLOBALS.map((name) => [name, true])), Promise, crypto, performance, setTimeout, TextEncoder, TextDecoder, structuredClone, isSecureContext: true };
    dropAmbientAuthority(scope);
    expect(missingEngineGlobals(scope)).toEqual([]);
  });
});
