import { describe, expect, it } from "vitest";
import { formatUsd } from "../src/utils/format-usd";
import { formatCost, formatTurnMeta } from "../src/ui/format";
import { promptRunBlockReason, spendCapAbortReason } from "../src/agent/turn-control";

describe("formatUsd", () => {
  it("writes two digits from one cent up and four digits below", () => {
    expect(formatUsd(12.5)).toBe("$12.50");
    expect(formatUsd(0.01)).toBe("$0.01");
    expect(formatUsd(0.0073)).toBe("$0.0073");
    expect(formatUsd(0.005)).toBe("$0.0050");
  });

  it("never writes $NaN or a negative amount", () => {
    expect(formatUsd(Number.NaN)).toBe("$0.00");
    expect(formatUsd(-3)).toBe("$0.00");
    expect(formatUsd(0)).toBe("$0.00");
  });

  it("is the one writer: the composer chip uses it too", () => {
    expect(formatCost(0.0073)).toBe(formatUsd(0.0073));
  });
});

describe("spend cap messages use it (a small cap must not read as $0.00 or $0.01)", () => {
  it("per-conversation cap, in a turn and before a turn", () => {
    const input = { isStreaming: true, spendCapUsd: 0.005, sessionCostUsd: 0.0073 };
    expect(spendCapAbortReason(input)).toBe("Spend cap of $0.0050 reached — stopped this turn.");
    expect(promptRunBlockReason({ ...input, isStreaming: false, hasApiKey: true, provider: "openrouter" })).toContain(
      'Spend cap of $0.0050 reached for this conversation. Raise "Spend cap per conversation"',
    );
  });

  it("all-conversations cap names both amounts", () => {
    const text = spendCapAbortReason({ isStreaming: true, spendCapUsd: 0, sessionCostUsd: 0, totalCapUsd: 0.005, totalSpentUsd: 0.0073 });
    expect(text).toContain("Spend cap of $0.0050 reached across all conversations ($0.0073 spent)");
  });
});

describe("the per-answer meta line", () => {
  it("writes a sub-cent cost with the same four digits as the cap messages", () => {
    const usage = { totalTokens: 100, cost: { total: 0.0073 } } as never;
    expect(formatTurnMeta({ usage })).toContain("$0.0073");
    expect(formatTurnMeta({ usage })).not.toContain("$0.007 ");
  });
});
