import { describe, expect, it } from "vitest";
import { FOLDER_PREFIX } from "../../src/ui/autocomplete";
import type { ContextAttachment } from "../../src/ui/context-attachments";
import { renderContextChips } from "../../src/ui/context-chip-renderer";

function root(): HTMLElement {
  return document.createElement("div");
}

function all(parent: HTMLElement, cls: string): HTMLElement[] {
  return Array.from(parent.querySelectorAll<HTMLElement>(`.${cls}`));
}

function chipTextParts(chip: HTMLElement): string[] {
  return Array.from(chip.children).map((child) => child.textContent ?? "").filter(Boolean);
}

function keydown(el: HTMLElement, key: string): void {
  el.dispatchEvent(new KeyboardEvent("keydown", { key, cancelable: true }));
}

describe("context chip renderer", () => {
  it("renders explicit attachments in a stable order, and no chip for the active note (U7 #4)", () => {
    const parent = root();
    const selection: ContextAttachment = {
      type: "text",
      id: "selection:1",
      label: "Selection",
      text: "Selected text",
    };

    renderContextChips(parent, {
      attachments: [`${FOLDER_PREFIX}Projects`, "Images/photo.png", selection],
    }, {
      removeAttachment: () => {},
    });

    const chips = all(parent, "agentic-chat-chip");
    expect(chips.map(chipTextParts)).toEqual([
      ["Projects"],
      ["Images/photo.png"],
      ["Selection"],
    ]);
    expect(chips.some((chip) => chip.className.includes("is-active-note"))).toBe(false);
    expect(chips.some((chip) => chip.className.includes("is-scope"))).toBe(false);
  });

  it("removes a chip from the keyboard: Enter and Space, with a label (A01-M35)", () => {
    const parent = root();
    const events: string[] = [];
    renderContextChips(parent, { attachments: [`${FOLDER_PREFIX}Projects`] }, { removeAttachment: (entry) => events.push(typeof entry === "string" ? entry : entry.id) });

    const [remove] = all(parent, "agentic-chat-chip-remove");
    expect(remove.getAttribute("role")).toBe("button");
    expect(remove.getAttribute("tabindex")).toBe("0");
    expect(remove.getAttribute("aria-label")).toBe("Remove from context");
    keydown(remove, "Tab");
    expect(events).toEqual([]);
    keydown(remove, "Enter");
    keydown(remove, " ");
    expect(events).toHaveLength(2);
  });

  it("wires remove callbacks to the matching chip", () => {
    const parent = root();
    const events: string[] = [];
    const attachment = `${FOLDER_PREFIX}Projects`;

    renderContextChips(parent, {
      attachments: [attachment],
    }, {
      removeAttachment: (entry) => events.push(`attachment:${entry}`),
    });

    for (const remove of all(parent, "agentic-chat-chip-remove")) remove.click();

    expect(events).toEqual([`attachment:${attachment}`]);
  });
});
