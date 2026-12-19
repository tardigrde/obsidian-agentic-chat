import { describe, expect, it } from "vitest";
import { MemorySecretStore, settingsForStorage } from "../../../src/secrets/secret-store";
import { DEFAULT_SETTINGS, mergeSettings } from "../../../src/settings-schema";

describe("P4 settings records", () => {
  it("A06-M2: keeps unknown keys inside spendLedger through load and save", () => {
    const stored = {
      settingsVersion: DEFAULT_SETTINGS.settingsVersion,
      spendLedger: {
        days: { "2026-12-04": 2.5 },
        futureByModel: { "model-x": 12 },
      },
    };
    const merged = mergeSettings(stored as never) as unknown as Record<string, unknown>;
    const ledger = merged.spendLedger as Record<string, unknown>;
    expect(ledger.days).toEqual({ "2026-12-04": 2.5 });
    expect(ledger.futureByModel).toEqual({ "model-x": 12 });
    const saved = settingsForStorage(merged as never, new MemorySecretStore()) as unknown as Record<string, unknown>;
    expect((saved.spendLedger as Record<string, unknown>).futureByModel).toEqual({ "model-x": 12 });
  });

  it("A01-M23: keeps unknown newer enum and approval values on save, while runtime uses the safe default", () => {
    const stored = {
      settingsVersion: DEFAULT_SETTINGS.settingsVersion,
      provider: "future-provider",
      openaiCompatibleApiFormat: "future-format",
      approval: {
        perTool: { write: "review" },
        perMcpTool: { srv: { tool: "hold" } },
      },
    };
    const merged = mergeSettings(stored as never);
    expect(merged.provider).toBe(DEFAULT_SETTINGS.provider);
    expect(merged.openaiCompatibleApiFormat).toBe(DEFAULT_SETTINGS.openaiCompatibleApiFormat);
    expect(merged.approval.perTool).toEqual({});
    const saved = settingsForStorage(merged, new MemorySecretStore()) as unknown as Record<string, unknown>;
    expect(saved.provider).toBe("future-provider");
    expect(saved.openaiCompatibleApiFormat).toBe("future-format");
    expect(saved.approval).toMatchObject({
      perTool: { write: "review" },
      perMcpTool: { srv: { tool: "hold" } },
    });
    // A value the user changed in this build replaces the preserved newer value.
    merged.provider = "ollama";
    const changed = settingsForStorage(merged, new MemorySecretStore()) as unknown as Record<string, unknown>;
    expect(changed.provider).toBe("ollama");
  });
});
