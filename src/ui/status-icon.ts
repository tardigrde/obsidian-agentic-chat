import { setIcon } from "obsidian";

import type { StepStatus } from "./activity-summary";

/** `partial`: finished, but a call was denied or stopped. */
export type ActivityState = "running" | "needs-you" | "done" | "partial" | "error";

export function renderStatusIcon(el: HTMLElement, state: ActivityState | StepStatus): void {
  el.empty();
  el.removeClasses(["is-running", "is-needs-you", "is-done", "is-partial", "is-error"]);
  el.addClass(`is-${state}`);
  if (state === "running") {
    el.createSpan({ cls: "agentic-chat-spinner" });
    return;
  }
  const icons = { "needs-you": "hand", done: "check-circle-2", partial: "alert-triangle", error: "alert-circle" } as const;
  setIcon(el, icons[state]);
}
