import { describe, expect, it } from "vitest";
import { parseYaml } from "obsidian";
import { FakeVault } from "../../helpers/fake-vault";
import { VAULT_SEMANTICS, type SemanticsVault } from "../../support/vault-semantics";

// The same table runs against real Obsidian in test/e2e/specs/vault-semantics.e2e.ts.
describe("FakeVault and the obsidian mock behave like Obsidian", () => {
  for (const testCase of VAULT_SEMANTICS) {
    it(testCase.name, async () => {
      const vault = new FakeVault() as unknown as SemanticsVault;
      expect(await testCase.run(vault, parseYaml, "vs-unit")).toEqual(testCase.expected);
    });
  }
});
