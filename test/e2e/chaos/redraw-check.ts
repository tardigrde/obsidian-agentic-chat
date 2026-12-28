import { browser } from "@wdio/globals";
import { clockRestarted, redrawLoss, type OracleFinding } from "../../../scripts/chaos/oracles";
import { chatParts, untilQuiet } from "./page-probe";

/**
 * Draw the open chat again, as a tab switch does, and compare it with itself.
 * The fuzz run and the acceptance scenarios both use it (#837).
 */
export async function redrawFindings(): Promise<OracleFinding[]> {
  // A dialog can hold the keyboard, and a redraw would end an open edit's look.
  if (await browser.execute(() => document.querySelector(".modal-container, .agentic-chat-user.is-editing") !== null)) return [];
  const before = await browser.execute(chatParts);
  const failure = await browser.executeObsidian(({ app }) => {
    const view = app.workspace.getLeavesOfType("agentic-chat-chat-view")[0]?.view as unknown as { renderActiveTab?: () => void } | undefined;
    if (typeof view?.renderActiveTab !== "function") return "no view";
    try {
      view.renderActiveTab();
      return "";
    } catch (error) {
      return String(error);
    }
  });
  if (failure === "no view") return [];
  if (failure) return [{ severity: "S2", oracle: "redraw", message: `drawing the chat again throws: ${failure.slice(0, 120)}` }];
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
  return [...(restarted ? [restarted] : []), ...lost];
}
