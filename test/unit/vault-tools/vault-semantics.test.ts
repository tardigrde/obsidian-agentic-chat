import { describe, expect, it } from "vitest";
import { parseYaml } from "obsidian";
import { FakeVault } from "../../helpers/fake-vault";
import { FakeAdapter } from "../../support/fake-adapter";
import { VAULT_SEMANTICS, type SemanticsVault } from "../../support/vault-semantics";

// The same table runs against real Obsidian in test/e2e/specs/vault-semantics.e2e.ts.
describe("FakeVault and the obsidian mock behave like Obsidian", () => {
  // FakeVault's adapter has no remove, append or stat: those rows run against FakeAdapter below.
  const supported = (testCase: (typeof VAULT_SEMANTICS)[number]) => (testCase.needs ?? []).every((method) => method in new FakeVault().adapter);
  for (const testCase of VAULT_SEMANTICS.filter(supported)) {
    it(testCase.name, async () => {
      const vault = new FakeVault() as unknown as SemanticsVault;
      expect(await testCase.run(vault, parseYaml, "vs-unit")).toEqual(testCase.expected);
    });
  }
});

// The adapter rows also run against FakeAdapter, the adapter most unit tests use.
describe("FakeAdapter behaves like Obsidian's adapter", () => {
  for (const testCase of VAULT_SEMANTICS.filter((entry) => entry.name.startsWith("adapter:"))) {
    it(testCase.name, async () => {
      const vault = { adapter: new FakeAdapter() } as unknown as SemanticsVault;
      expect(await testCase.run(vault, parseYaml, "vs-unit")).toEqual(testCase.expected);
    });
  }
});

// Fake-only bookkeeping (#426 item 21): a folder is indexed or disk-only, never both.
describe("FakeVault keeps a folder indexed or disk-only, never both", () => {
  it("refuses to mark an indexed folder disk-only", async () => {
    const vault = new FakeVault();
    await vault.createFolder("notes");
    expect(() => vault.addDiskOnlyFolder("notes")).toThrow(/indexed/);
  });

  it("indexes a disk-only folder once the vault creates it, and renames it once", async () => {
    const vault = new FakeVault();
    vault.addDiskOnlyFolder("drafts");
    await vault.createFolder("drafts/inner");
    await vault.adapter.rename("drafts", "archive");
    expect(vault.getAbstractFileByPath("archive")).not.toBeNull();
    expect(vault.getAbstractFileByPath("archive/inner")).not.toBeNull();
    expect(await vault.adapter.exists("drafts")).toBe(false);
  });
});
