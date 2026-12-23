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
    if (!(await confirmYoloSwitch(options.app, options.saveConfirmYolo))) return null;
  }
  return target;
}

/** Ask before YOLO, and keep "Don't ask again". */
export async function confirmYoloSwitch(app: App, saveConfirmYolo: () => Promise<void>): Promise<boolean> {
  const { confirmed, checked } = await confirmWithOption(app, {
    title: "Switch to YOLO?",
    message:
      "YOLO runs vault changes and MCP tools without asking. A per-tool Ask or Deny, an MCP server Deny, and a " +
      "recursive folder delete still apply. The chat returns to Safe when Obsidian restarts.",
    confirmText: "Switch to YOLO",
    checkboxLabel: "Don't ask again",
  });
  if (!confirmed) return false;
  if (checked) {
    try {
      await saveConfirmYolo();
    } catch (error) {
      showErrorNotice(`Could not save the YOLO confirmation choice: ${errorMessage(error)}`);
    }
  }
  return true;
}
