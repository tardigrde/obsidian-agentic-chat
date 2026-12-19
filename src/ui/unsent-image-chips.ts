import type { App } from "obsidian";
import { FOLDER_PREFIX } from "./autocomplete";
import type { ContextAttachment } from "./context-attachments";
import { isImagePath } from "./image-attachments";
import { findVaultFile } from "../vault/path-lookup";

/** The image chips the model will not get. A `folder:` chip is a folder, unless a real file has that name. */
export function unsentImageChips(app: App, attachments: ContextAttachment[]): string[] {
  return attachments.filter(
    (entry): entry is string => typeof entry === "string" && isImagePath(entry) && (!entry.startsWith(FOLDER_PREFIX) || findVaultFile(app, entry) !== undefined),
  );
}
