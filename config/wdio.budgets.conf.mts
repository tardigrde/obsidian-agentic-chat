import { config as baseConfig } from "./wdio.conf.mts";

/** The speed measurements (`npm run budgets`). Not part of the app suite. */
export const config: WebdriverIO.Config = {
  ...baseConfig,
  specs: ["../test/e2e/budgets/speed.budget.ts"],
  exclude: [],
  maxInstances: 1,
  mochaOpts: { ...baseConfig.mochaOpts, timeout: 5 * 60 * 1000 },
};
