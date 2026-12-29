import { browser } from "@wdio/globals";
import { clockRestarted, redrawLoss, type OracleFinding } from "../../../scripts/chaos/oracles";
import type { RedrawCheckResult } from "../../support/screen-check";
import { chatParts, untilQuiet } from "./page-probe";

/**
 * Draw the open chat again, as a tab switch does, and classify the outcome into
 * checked / not-applicable / invariant-failed / probe-failed.
 */
export async function runRedrawCheck(): Promise<RedrawCheckResult> {
  try {
    // A dialog can hold the keyboard, and a redraw would end an open edit's look.
    if (await browser.execute(() => document.querySelector(".modal-container, .agentic-chat-user.is-editing") !== null)) {
      return { status: "not-applicable", reason: "modal-or-edit-open" };
    }
    const before = await browser.execute(chatParts);
    const failure = await browser.executeObsidian(({ app }) => {
      const leaf = app.workspace.getLeavesOfType("agentic-chat-chat-view")[0];
      if (!leaf) return "no view";
      const view = leaf.view as unknown as { renderActiveTab?: () => void } | undefined;
      if (typeof view?.renderActiveTab !== "function") return "missing-hook";
      try {
        view.renderActiveTab();
        return "";
      } catch (error) {
        return String(error);
      }
    });
    if (failure === "no view") return { status: "not-applicable", reason: "no-chat-view" };
    if (failure === "missing-hook") {
      return { status: "probe-failed", error: "chat view is missing renderActiveTab" };
    }
    if (failure) {
      return {
        status: "invariant-failed",
        findings: [{ severity: "S2", oracle: "redraw", message: `drawing the chat again throws: ${failure.slice(0, 120)}` }],
      };
    }
    await browser.execute(untilQuiet, 250);
    // A turn that starts, ends or was just stopped moves for a moment: only what stays lost counts.
    const deadline = Date.now() + 3_000;
    const first = await browser.execute(chatParts);
    const restarted = clockRestarted(before, first);
    let lost = redrawLoss(before, first);
    while (lost.length > 0 && Date.now() < deadline) {
      await browser.pause(300);
      lost = redrawLoss(before, await browser.execute(chatParts));
    }
    const findings = [...(restarted ? [restarted] : []), ...lost];
    return findings.length > 0 ? { status: "invariant-failed", findings } : { status: "checked" };
  } catch (error) {
    return { status: "probe-failed", error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Draw the open chat again, as a tab switch does, and return any findings.
 * The fuzz run uses this wrapper; acceptance scenarios call {@link runRedrawCheck}.
 */
export async function redrawFindings(): Promise<OracleFinding[]> {
  const result = await runRedrawCheck();
  if (result.status === "invariant-failed") return result.findings;
  if (result.status === "probe-failed") throw new Error(result.error);
  return [];
}
