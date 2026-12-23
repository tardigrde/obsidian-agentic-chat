import type { App } from "obsidian";
import { validateModeTransition } from "../agent/modes";
import { errorMessage } from "../utils/errors";
import { confirmWithOption } from "./confirm-modal";
import { showErrorNotice, showNotice } from "./notifications";

/** Resolve a Safe/YOLO toggle: gate, one-time confirmation, persistence; null when refused. */
export async function resolveModeToggle(options: {
  app: App;
  mode: "safe" | "yolo";
  busy: boolean;
  confirmYolo: boolean;
  saveConfirmYolo: () => Promise<void>;
}): Promise<"safe" | "yolo" | null> {
  const target = options.mode === "yolo" ? "safe" : "yolo";
  const blocked = validateModeTransition(options.busy);
  if (blocked) {
    showNotice(blocked);
    return null;
  }
  if (target === "yolo" && options.confirmYolo) {
    const { confirmed, checked } = await confirmWithOption(options.app, {
      title: "Switch to YOLO?",
      message:
        "YOLO runs vault changes and MCP tools without asking. A per-tool Ask or Deny, an MCP server Deny, and a " +
        "recursive folder delete still apply. The chat returns to Safe when Obsidian restarts.",
      confirmText: "Switch to YOLO",
      checkboxLabel: "Don't ask again",
    });
    if (!confirmed) return null;
    if (checked) {
      try {
        await options.saveConfirmYolo();
      } catch (error) {
        showErrorNotice(`Could not save the YOLO confirmation choice: ${errorMessage(error)}`);
      }
    }
  }
  return target;
}
