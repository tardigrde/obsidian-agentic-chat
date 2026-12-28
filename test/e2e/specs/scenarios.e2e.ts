import { after, describe, it } from "mocha";
import { PHONE_PASS, runScenario, runsInThisPass, screenChecks, type Scenario } from "../support/scenario";
import * as approval from "../scenarios/approval.scenario";
import * as approvalCards from "../scenarios/approval-cards.scenario";
import * as limits from "../scenarios/limits.scenario";
import * as tabs from "../scenarios/tabs.scenario";
import * as sessionKeeps from "../scenarios/session-keeps.scenario";
import * as approvalMore from "../scenarios/approval-more.scenario";
import * as approvalYolo from "../scenarios/approval-yolo.scenario";
import * as codemode from "../scenarios/codemode.scenario";
import * as turnRecovery from "../scenarios/turn-recovery.scenario";
import * as privacy from "../scenarios/privacy.scenario";
import * as subagent from "../scenarios/subagent.scenario";
import * as turn from "../scenarios/turn.scenario";
import * as turnMore from "../scenarios/turn-more.scenario";
import * as commands from "../scenarios/commands.scenario";
import * as compaction from "../scenarios/compaction.scenario";
import * as models from "../scenarios/models.scenario";
import * as settingsMode from "../scenarios/settings-mode.scenario";
import * as mcp from "../scenarios/mcp.scenario";
import * as mcpOauth from "../scenarios/mcp-oauth.scenario";

/**
 * Acceptance scenarios (plan B3): each one runs on a clean app against a fake
 * gateway and checks four oracles (see `../support/scenario.ts`). A scenario is
 * 20-40 lines in `../scenarios/*.scenario.ts`; add it to this list.
 */
const ALL: Scenario[] = [...Object.values(approval), ...Object.values(approvalMore), ...Object.values(sessionKeeps), ...Object.values(tabs), ...Object.values(limits), ...Object.values(approvalCards), ...Object.values(approvalYolo), ...Object.values(privacy), ...Object.values(turn), ...Object.values(turnMore), ...Object.values(turnRecovery), ...Object.values(subagent), ...Object.values(commands), ...Object.values(compaction), ...Object.values(models), ...Object.values(settingsMode), ...Object.values(mcp), ...Object.values(mcpOauth), ...Object.values(codemode)];
// The phone pass (`verify -- app --mobile scenarios`) runs the scenarios that say `phone: true`.
const SCENARIOS = ALL.filter(runsInThisPass);

describe("acceptance scenarios", function () {
  after(function () {
    // The count shows a check that stopped running; findings do not fail the run.
    console.warn(`[screen-check] ran after ${screenChecks.ran} of ${SCENARIOS.length} scenarios, ${screenChecks.findings} finding(s)`);
  });

  for (const scenario of SCENARIOS) {
    it(`${scenario.id} [${scenario.claims.join(", ")}]${PHONE_PASS ? " (phone)" : ""}`, async function () {
      await runScenario(scenario);
    });
  }
});
