import { describe, expect, it } from "vitest";
import type { App } from "obsidian";
import { confirmWithOption } from "../../src/ui/confirm-modal";

/** The confirm dialog can carry one optional checkbox (the YOLO "Don't ask again"). */
describe("confirmWithOption", () => {
  it("returns confirmed and unchecked by default", async () => {
    const decision = confirmWithOption({} as App, {
      title: "Switch to YOLO?",
      message: "Continue?",
      confirmText: "Switch to YOLO",
      checkboxLabel: "Don't ask again",
    });
    const modal = document.querySelector<HTMLElement>(".modal-container .modal")!;
    expect(modal.textContent).toContain("Don't ask again");
    Array.from(modal.querySelectorAll<HTMLButtonElement>("button"))
      .find((button) => button.textContent === "Switch to YOLO")
      ?.click();
    await expect(decision).resolves.toEqual({ confirmed: true, checked: false });
  });

  it("reports the checkbox state, and Cancel resolves confirmed false", async () => {
    const accepted = confirmWithOption({} as App, {
      title: "Switch to YOLO?",
      message: "Continue?",
      confirmText: "Switch to YOLO",
      checkboxLabel: "Don't ask again",
    });
    let modal = document.querySelector<HTMLElement>(".modal-container .modal")!;
    modal.querySelector<HTMLElement>(".checkbox-container")?.click();
    Array.from(modal.querySelectorAll<HTMLButtonElement>("button"))
      .find((button) => button.textContent === "Switch to YOLO")
      ?.click();
    await expect(accepted).resolves.toEqual({ confirmed: true, checked: true });

    const cancelled = confirmWithOption({} as App, {
      title: "Switch to YOLO?",
      message: "Continue?",
      checkboxLabel: "Don't ask again",
    });
    modal = document.querySelector<HTMLElement>(".modal-container .modal")!;
    modal.querySelector<HTMLElement>(".checkbox-container")?.click();
    Array.from(modal.querySelectorAll<HTMLButtonElement>("button"))
      .find((button) => button.textContent === "Cancel")
      ?.click();
    await expect(cancelled).resolves.toEqual({ confirmed: false, checked: true });
  });
});
