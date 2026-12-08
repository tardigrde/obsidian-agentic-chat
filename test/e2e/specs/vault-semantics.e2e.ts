import { browser, expect } from "@wdio/globals";
import { describe, it } from "mocha";
import { VAULT_SEMANTICS } from "../../support/vault-semantics";

/**
 * The vault-semantics table in real Obsidian. The same table runs against
 * FakeVault and the obsidian mock in test/unit/vault-tools/vault-semantics.test.ts: when this
 * spec and that test disagree, the fake is wrong.
 */
describe("vault semantics: the fakes' table holds in real Obsidian", () => {
  for (const [index, testCase] of VAULT_SEMANTICS.entries()) {
    it(testCase.name, async () => {
      const result = await browser.executeObsidian(
        async ({ app, obsidian }, source, dir) => {
          // The table case arrives as source text: the page cannot import test modules.
          const run = new Function(`return (${source});`)() as (vault: unknown, parseYaml: unknown, dir: string) => Promise<unknown>;
          return await run(app.vault, obsidian.parseYaml, dir);
        },
        testCase.run.toString(),
        `vs-e2e-${index}-${Date.now()}`,
      );
      expect(result).toEqual(testCase.expected);
    });
  }
});
