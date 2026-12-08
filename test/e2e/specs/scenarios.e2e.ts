import { describe, it } from "mocha";
import { runScenario, type Scenario } from "../support/scenario";
import * as approval from "../scenarios/approval.scenario";
import * as privacy from "../scenarios/privacy.scenario";
import * as turn from "../scenarios/turn.scenario";

/**
 * Acceptance scenarios (plan B3): each one runs on a clean app against a fake
 * gateway and checks four oracles (see `../support/scenario.ts`). A scenario is
 * 20-40 lines in `../scenarios/*.scenario.ts`; add it to this list.
 */
const ALL: Scenario[] = [...Object.values(approval), ...Object.values(privacy), ...Object.values(turn)];
// The phone pass (`verify -- app --mobile scenarios`) runs the scenarios that say `phone: true`.
const PHONE_PASS = process.env.AGENTIC_CHAT_E2E_MOBILE_VIEWPORT === "1";
const SCENARIOS = PHONE_PASS ? ALL.filter((scenario) => scenario.phone) : ALL;

describe("acceptance scenarios", function () {
  for (const scenario of SCENARIOS) {
    it(`${scenario.id} [${scenario.claims.join(", ")}]${PHONE_PASS ? " (phone)" : ""}`, async function () {
      await runScenario(scenario);
    });
  }
});
