import { Component, Modal, type App } from "obsidian";
import { describe, expect, it } from "vitest";
import { openDialog } from "../../src/ui/open-dialogs";

/** Obsidian closes no dialog of a plugin that it unloads. */

class Counted extends Modal {
  closed = 0;
  close(): void {
    this.closed += 1;
    super.close();
  }
}

function setup() {
  const owner = new Component();
  owner.load();
  const dialog = new Counted({} as App);
  openDialog(owner, dialog);
  return { owner, dialog };
}

describe("a dialog of the plugin", () => {
  it("closes when its owner unloads", () => {
    const { owner } = setup();
    expect(document.querySelectorAll(".modal-container")).toHaveLength(1);
    owner.unload();
    expect(document.querySelectorAll(".modal-container")).toHaveLength(0);
  });

  it("is not closed a second time after the user closed it", () => {
    const { owner, dialog } = setup();
    dialog.close();
    owner.unload();
    expect(dialog.closed).toBe(1);
  });
});
