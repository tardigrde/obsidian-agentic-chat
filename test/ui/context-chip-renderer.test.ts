import { describe, expect, it } from "vitest";
import { FOLDER_PREFIX } from "../../src/ui/autocomplete";
import type { ContextAttachment } from "../../src/ui/context-attachments";
import { renderContextChips, renderPendingQueueChip } from "../../src/ui/context-chip-renderer";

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

  it("renders the queued prompt as a pending chip with a preview", () => {
    const parent = root();

    renderPendingQueueChip(parent, { text: "fix the typo in section 3" }, { cancel: () => {} });

    const chips = all(parent, "agentic-chat-chip");
    expect(chips).toHaveLength(1);
    const chip = chips[0];
    expect(chip.className).toContain("is-pending");
    expect(chipTextParts(chip)).toEqual(["queued", "fix the typo in section 3"]);
    expect(chip.getAttribute("title")).toBe("Sends when the agent finishes. Remove to cancel — the draft stays in the composer.");
  });

  it("truncates a long queued preview", () => {
    const parent = root();

    renderPendingQueueChip(parent, { text: "x".repeat(200) }, { cancel: () => {} });

    const preview = all(parent, "agentic-chat-chip-text");
    expect(preview).toHaveLength(1);
    expect(preview[0].textContent).toHaveLength(81);
    expect(preview[0].textContent?.endsWith("…")).toBe(true);
  });

  it("wires the pending chip remove button to cancel", () => {
    const parent = root();
    let cancelled = 0;

    renderPendingQueueChip(parent, { text: "queued" }, { cancel: () => { cancelled += 1; } });

    all(parent, "agentic-chat-chip-remove")[0].click();

    expect(cancelled).toBe(1);
  });

  it("exposes the pending chip remove control to keyboards", () => {
    const parent = root();
    let cancelled = 0;

    renderPendingQueueChip(parent, { text: "queued" }, { cancel: () => { cancelled += 1; } });

    const remove = all(parent, "agentic-chat-chip-remove")[0];
    expect(remove.getAttribute("role")).toBe("button");
    expect(remove.getAttribute("tabindex")).toBe("0");
    expect(remove.getAttribute("aria-label")).toBe("Cancel queued prompt");

    keydown(remove, "Enter");
    keydown(remove, " ");
    keydown(remove, "Tab");
    expect(cancelled).toBe(2);
  });
});
