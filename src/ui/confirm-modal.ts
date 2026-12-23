import { App, ButtonComponent, Modal, Setting } from "obsidian";

export interface ConfirmModalOptions {
  title: string;
  message: string;
  /** A list under the message, and a line under the list. */
  points?: readonly string[];
  footer?: string;
  /** Confirm button label. Defaults to "Confirm". */
  confirmText?: string;
  /** Cancel button label. Defaults to "Cancel". */
  cancelText?: string;
  destructive?: boolean;
  /** Optional checkbox label, unchecked by default. */
  checkboxLabel?: string;
}

export interface ConfirmModalResult {
  confirmed: boolean;
  /** Whether the optional checkbox was checked when the dialog settled. */
  checked: boolean;
}

/**
 * Ask for a yes/no decision with an Obsidian Modal. The returned promise
 * resolves true only when the user presses the confirm button; closing the
 * modal any other way resolves false.
 *
 * The base Modal class handles the focus trap, Escape, and the scrim. All DOM
 * is built through Obsidian's own Setting/ButtonComponent helpers, so it is
 * safe in a popout window.
 */
export function confirmWithModal(app: App, options: ConfirmModalOptions): Promise<boolean> {
  return confirmWithOption(app, options).then((result) => result.confirmed);
}

/** Like {@link confirmWithModal}, and also reports an optional checkbox. */
export function confirmWithOption(app: App, options: ConfirmModalOptions): Promise<ConfirmModalResult> {
  return new Promise((resolve) => {
    new ConfirmModal(app, options, resolve).open();
  });
}

class ConfirmModal extends Modal {
  private settled = false;
  private checked = false;

  constructor(
    app: App,
    private readonly options: ConfirmModalOptions,
    private readonly resolve: (result: ConfirmModalResult) => void,
  ) {
    super(app);
  }

  onOpen(): void {
    this.setTitle(this.options.title);
    this.contentEl.createEl("p", { text: this.options.message });
    if (this.options.points) {
      const list = this.contentEl.createEl("ul");
      for (const point of this.options.points) list.createEl("li", { text: point });
    }
    if (this.options.footer) this.contentEl.createEl("p", { text: this.options.footer });
    if (this.options.checkboxLabel) {
      new Setting(this.contentEl).setName(this.options.checkboxLabel).addToggle((toggle) => {
        toggle.setValue(false);
        toggle.onChange((value) => {
          this.checked = value;
        });
      });
    }

    new Setting(this.contentEl)
      .addButton((button) => {
        button.setButtonText(this.options.cancelText ?? "Cancel").onClick(() => this.settle(false));
        this.focusOnOpen(button);
      })
      .addButton((button) => {
        button
          .setButtonText(this.options.confirmText ?? "Confirm")
          .setCta()
          .onClick(() => this.settle(true));
        if (this.options.destructive) button.setDestructive();
      });
  }

  onClose(): void {
    this.contentEl.empty();
    // Escape, the scrim, or the close control must settle the promise too.
    this.settle(false);
  }

  private settle(confirmed: boolean): void {
    if (this.settled) return;
    this.settled = true;
    this.resolve({ confirmed, checked: this.checked });
    this.close();
  }

  /** Move focus to the safe choice once the modal is attached. */
  private focusOnOpen(button: ButtonComponent): void {
    queueMicrotask(() => button.buttonEl.focus());
  }
}
