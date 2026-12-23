import { describe, it } from "mocha";
import { runScenario, type Scenario } from "../support/scenario";
import * as autoMode from "../scenarios/auto-mode.scenario";
import * as commandLine from "../scenarios/command-line.scenario";
import * as compose from "../scenarios/compose.scenario";
import * as delegation from "../scenarios/delegation.scenario";
import * as mcpSettings from "../scenarios/mcp-settings.scenario";
import * as sessions from "../scenarios/sessions.scenario";
import * as settings from "../scenarios/settings.scenario";
import * as turnControl from "../scenarios/turn-control.scenario";

/**
 * More acceptance scenarios (#817), in a second spec file so that CI can put
 * them on another shard than `scenarios.e2e.ts`. Same runner, same four
 * oracles: add a new `*.scenario.ts` module here.
 */
const ALL: Scenario[] = [settings, sessions, compose, turnControl, commandLine, mcpSettings, delegation, autoMode].flatMap((module) => Object.values(module));
// The phone pass (`verify -- app --mobile acceptance`) runs the scenarios that say `phone`.
const PHONE_PASS = process.env.AGENTIC_CHAT_E2E_MOBILE_VIEWPORT === "1";
const SCENARIOS = ALL.filter((scenario) => (PHONE_PASS ? scenario.phone : scenario.phone !== "only"));

describe("acceptance scenarios, second set", function () {
  for (const scenario of SCENARIOS) {
    it(`${scenario.id} [${scenario.claims.join(", ")}]${PHONE_PASS ? " (phone)" : ""}`, async function () {
      await runScenario(scenario);
    });
  }
});
