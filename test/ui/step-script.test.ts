import { describe, expect, it } from "vitest";
import { ActivityLine } from "../../src/ui/activity-line";

/** A run_script step row: the summary in the head, the source folded, and the run record from `details`. */

const ARGS = JSON.stringify({ summary: "Count notes per tag", tools: ["vault_inspect", "web_search"], source: "return 1;" });

function scriptRow(details: unknown): HTMLElement {
  const parent = document.createElement("div");
  const line = new ActivityLine(parent, { live: false });
  line.startStep("call-1", "run_script", ARGS);
  line.endStep("call-1", '{"draft":3}', false, { details });
  return parent.querySelector<HTMLElement>('[data-ac="step"]')!;
}

describe("script step row", () => {
  it("shows the summary, the tools, the folded source, and each call", () => {
    const row = scriptRow({
      v: 1,
      status: "ok",
      calls: 3,
      failedCalls: 1,
      durationMs: 1200,
      callLog: [
        { tool: "vault_inspect", ok: true },
        { tool: "vault_inspect", ok: true },
        { tool: "web_search", ok: false, kind: "TooManyWebSearches" },
      ],
    });

    expect(row.querySelector(".agentic-chat-step-name")?.textContent).toBe("Script");
    expect(row.querySelector(".agentic-chat-step-arg")?.textContent).toBe("Count notes per tag");
    expect(row.textContent).toContain("tools: vault_inspect, web_search");
    const source = row.querySelector<HTMLDetailsElement>("details.agentic-chat-step-script");
    expect(source?.open).toBe(false);
    expect(source?.querySelector("pre")?.textContent).toBe("return 1;");
    expect(row.querySelector(".agentic-chat-step-script-run .agentic-chat-step-call-args")?.textContent).toBe("3 calls · 1 failed · 1.2s");
    expect([...row.querySelectorAll(".agentic-chat-step-script-calls li")].map((item) => item.textContent)).toEqual([
      "vault_inspect",
      "vault_inspect",
      "web_search: TooManyWebSearches",
    ]);
  });

  it("renders a damaged call list from a stored session without failing", () => {
    const row = scriptRow({ v: 1, calls: 2, callLog: [null, { tool: 7 }] });
    expect([...row.querySelectorAll(".agentic-chat-step-script-calls li")].map((item) => item.textContent)).toEqual(["?: failed", "?: failed"]);
  });

  it("renders a plain row for a step record of another version", () => {
    const row = scriptRow({ v: 2, calls: 3, callLog: [{ tool: "read", ok: true }] });
    expect(row.querySelector(".agentic-chat-step-script-run")).toBeNull();
    expect(row.querySelector(".agentic-chat-step-arg")?.textContent).toBe("Count notes per tag");
  });
});
