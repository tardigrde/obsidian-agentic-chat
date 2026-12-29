import { TFile, TFolder, type App } from "obsidian";
import type { ImageContent } from "@earendil-works/pi-ai";
import { isInstructionFilePath } from "../agent/instructions";
import { buildAttachmentSection } from "./attachments";
import { buildActiveNotePointer, MAX_OPEN_NOTES } from "./active-note";
import { attachmentDisplayPath, parseAttachmentFragment, parseVaultAttachmentRef, type VaultAttachmentRef } from "./attachment-ref";
import { FOLDER_PREFIX } from "./autocomplete";
import { isTextContextAttachment, textContextSection, type ContextAttachment } from "./context-attachments";
import { arrayBufferToBase64, imageMimeType, isImagePath } from "./image-attachments";
import { shrinkImageForModel, type ImageCodec } from "./image-shrink";
import { extractNoteSlice } from "./note-slices";
import { composeContext } from "../agent/prompt-context";
import { findVaultFile } from "../vault/path-lookup";
import { selectionForPath } from "../vault/editor-for-path";
import { binaryKindByExtension, looksBinary } from "../vault/binary-file";

export interface PromptContextOptions {
  app: App;
  attachments: ContextAttachment[];
  activeNotePath: string | null;
  isPathIgnored: (path: string) => boolean;
  /**
   * The user-message text the model already holds in this session
   * ({@link sentUserText}). A context section that appears in it verbatim is
   * sent as a one-line "unchanged" stub instead of the full text again. The
   * active-note pointer is left out when it equals the latest one the model holds.
   */
  sentText?: string;
}

export interface ImageAttachmentOptions {
  app: App;
  attachments: ContextAttachment[];
  supportsImages: boolean;
  /** Decoder for the shrink step; tests inject one (happy-dom has no canvas). */
  imageCodec?: ImageCodec;
}

/** Build the `<context>` preamble sent before a user prompt. */
export async function buildPromptContext(options: PromptContextOptions): Promise<string> {
  const sections: string[] = [];
  for (const entry of options.attachments) {
    if (isTextContextAttachment(entry)) {
      sections.push(textContextSection(entry, entry.sourcePath ? options.isPathIgnored(entry.sourcePath) : false));
    } else if (entry.startsWith(FOLDER_PREFIX) && !findVaultFile(options.app, entry)) {
      const listing = folderListing(options, entry.slice(FOLDER_PREFIX.length));
      if (listing !== null) sections.push(listing);
    } else if (isImagePath(entry)) {
      // Images go to the model as multimodal parts, not text context.
      continue;
    } else {
      sections.push(await loadAttachmentSection(options, entry));
    }
  }

  // The pointer is read (workspace, selection) only when it can be sent.
  const pointer =
    options.activeNotePath && !isInstructionFilePath(options.activeNotePath) && !options.isPathIgnored(options.activeNotePath)
      ? activeNotePointer(options, options.activeNotePath)
      : null;
  return composeContext(sections, pointer, options.sentText);
}

/** Encode image attachments as multimodal content parts for the model. */
export async function loadImageAttachments(options: ImageAttachmentOptions): Promise<ImageContent[]> {
  if (!options.supportsImages) return [];
  const images: ImageContent[] = [];
  for (const entry of options.attachments) {
    if (isTextContextAttachment(entry)) continue;
    if (!isImagePath(entry)) continue;
    const file = options.app.vault.getAbstractFileByPath(entry);
    if (!(file instanceof TFile)) continue;
    try {
      const buffer = await options.app.vault.readBinary(file);
      // Shrink before base64: the model request and the session file both get the small copy (U5 #8).
      const shrunk = await shrinkImageForModel(buffer, imageMimeType(file.extension), options.imageCodec);
      // The path stays with the stored message: a redraw names the picture from it (#837).
      const image = { type: "image" as const, data: arrayBufferToBase64(shrunk.data), mimeType: shrunk.mimeType, path: file.path };
      images.push(image);
    } catch {
      // A missing/unreadable image just drops out; the text prompt still sends.
    }
  }
  return images;
}

async function loadAttachmentSection(options: PromptContextOptions, entry: string): Promise<string> {
  // A real file whose name contains # or ^ is that file, not a note with a subref.
  const named = findVaultFile(options.app, entry);
  const ref: VaultAttachmentRef = named ? { path: named.path, fragment: null } : resolveAttachmentRef(options, entry);
  const displayPath = attachmentDisplayPath(ref);
  if (options.isPathIgnored(ref.path)) {
    return buildAttachmentSection({ path: displayPath, full: null, restricted: true });
  }

  const binaryKind = binaryKindByExtension(ref.path);
  if (binaryKind) {
    return `Note "${displayPath}" is attached by reference (${binaryKind} is binary; cannot read as text). Use the read tool or an import tool to open it.`;
  }
  const file = options.app.vault.getAbstractFileByPath(ref.path);
  let full: string | null = null;
  if (file instanceof TFile) {
    try {
      full = await options.app.vault.cachedRead(file);
      if (looksBinary(full)) {
        return `Note "${displayPath}" is attached by reference (binary file; cannot read as text). Use the read tool to open it.`;
      }
    } catch {
      full = null;
    }
  }
  if (full !== null && ref.fragment) {
    const slice = extractNoteSlice(ref.path, full, ref.fragment);
    if (slice) return buildAttachmentSection({ path: slice.label, full: slice.text });
    return `Note "${displayPath}" is attached by reference (the ${ref.fragment.type} was not found). Use the read tool to open "${ref.path}".`;
  }
  return buildAttachmentSection({ path: displayPath, full });
}

/** Resolve a note path that may itself contain # or ^ plus a trailing heading/block ref (PR746-N8). */
function resolveAttachmentRef(options: PromptContextOptions, entry: string): VaultAttachmentRef {
  for (let index = entry.length - 1; index >= 1; index -= 1) {
    const delimiter = entry[index];
    if (delimiter !== "#" && delimiter !== "^") continue;
    const prefix = entry.slice(0, index);
    const file = findVaultFile(options.app, prefix);
    if (!file) continue;
    const fragment = parseAttachmentFragment(entry.slice(index));
    if (fragment) return { path: file.path, fragment };
  }
  const ref = parseVaultAttachmentRef(entry);
  const file = findVaultFile(options.app, ref.path);
  return file ? { ...ref, path: file.path } : ref;
}

/** The pointer for the active note: its path, the selection, and the other open notes. */
function activeNotePointer(options: PromptContextOptions, path: string): string {
  return buildActiveNotePointer({
    path,
    openPaths: openNotePaths(options.app, path, options.isPathIgnored),
    selection: activeSelection(options.app, path),
  });
}

/** Other open Markdown notes, in tab order. Ignored (private) paths never appear. */
function openNotePaths(app: App, activePath: string, isIgnored: (path: string) => boolean): string[] {
  const paths: string[] = [];
  const workspace = app.workspace as { iterateAllLeaves?: (callback: (leaf: { view: unknown }) => void) => void };
  workspace.iterateAllLeaves?.((leaf) => {
    const view = leaf.view as { file?: { path?: string; extension?: string } | null };
    const file = view?.file;
    if (!file?.path || file.extension?.toLowerCase() !== "md") return;
    if (file.path === activePath || isIgnored(file.path) || isInstructionFilePath(file.path) || paths.includes(file.path)) return;
    paths.push(file.path);
  });
  return paths.slice(0, MAX_OPEN_NOTES);
}

function activeSelection(app: App, path: string): string {
  return selectionForPath(app, path);
}

function folderListing(options: PromptContextOptions, folderPath: string): string | null {
  const folder =
    folderPath === "/" ? options.app.vault.getRoot() : options.app.vault.getAbstractFileByPath(folderPath);
  if (!(folder instanceof TFolder)) return null;
  const visible = folder.children.filter((child) => !options.isPathIgnored(child.path));
  const listing = visible
    .map((child) => (child instanceof TFolder ? `${child.name}/` : child.name))
    .join("\n");
  const hidden = folder.children.length - visible.length;
  const items = hidden === 1 ? "item" : "items";
  const note = hidden > 0 ? `${hidden} private ${items} hidden (Ignored paths setting or built-in protection).` : "";
  return `Folder listing for "${folderPath}":\n${listing || note || "(empty)"}`;
}
