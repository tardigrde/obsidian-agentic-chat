import { ledgerSpent, recordSpend as addToSpendLedger } from "./spend-ledger";
import type { SpendCapInput } from "./turn-control";
import type { AgenticChatSettings } from "../settings-schema";

/** Add one model call's cost to the plugin-wide ledger and save it. */
export function recordSpendUsd(
  settings: AgenticChatSettings,
  persistSettings: (() => void | Promise<void>) | undefined,
  usd: number,
): void {
  if (!addToSpendLedger(settings.spendLedger, usd)) return;
  void Promise.resolve(persistSettings?.()).catch(() =>
    console.warn("Agentic Chat: could not save the spend ledger; the all-conversations total may reset after a restart."),
  );
}

/** Spend cap input: the conversation total plus cost already in flight. */
export function spendCapInputFor(
  settings: AgenticChatSettings,
  sessionCostUsd: number,
  inFlightSessionCostUsd = 0,
): SpendCapInput {
  const { notifications, spendLedger } = settings;
  return {
    spendCapUsd: notifications.costCapUsd,
    sessionCostUsd: sessionCostUsd + inFlightSessionCostUsd,
    totalCapUsd: notifications.totalCapUsd,
    totalSpentUsd: ledgerSpent(spendLedger),
  };
}
