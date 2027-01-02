import type { Component, Modal } from "obsidian";

/**
 * Opens a dialog that closes with its owner (the plugin, or a chat). Obsidian
 * closes none when it unloads the plugin (an update, a reload), and one that
 * stays works on a plugin that is gone.
 */
export function openDialog(owner: Pick<Component, "register"> | undefined, dialog: Modal): void {
  let open: Modal | undefined = dialog;
  dialog.setCloseCallback(() => (open = undefined));
  owner?.register(() => open?.close());
  dialog.open();
}
