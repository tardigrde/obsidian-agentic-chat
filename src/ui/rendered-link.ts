import type { App } from "obsidian";
import { errorMessage } from "../utils/errors";
import { openSystemUrl } from "../platform/system-browser";
import { showErrorNotice } from "./notifications";

export async function openRenderedExternalLink(app: App, target: string): Promise<void> {
  try {
    await openSystemUrl(target);
  } catch (error) {
    showErrorNotice(`Could not open link: ${errorMessage(error)}`);
  }
}
