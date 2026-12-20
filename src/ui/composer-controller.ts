import { Platform, TFile, TFolder, type App } from "obsidian";
import type { AgentService } from "../agent/agent-service";
import { isInstructionFilePath } from "../agent/instructions";
import {
  type AcItem,
  type AcQuery,
  detectQuery,
  FOLDER_PREFIX,
  type MentionCandidate,
  resolve,
  runsOnChoose,
  suggest,
} from "./autocomplete";
import type { AutocompleteMenu } from "./autocomplete-menu";
import {
  type ActiveNoteState,
  autoActiveNotePath, privateActiveNotePath,
  effectiveActiveNote as computeEffectiveActiveNote,
} from "./active-note";
import { attachmentBasePath } from "./attachment-ref";
import type { ChatTabWorkingState } from "./chat-tab-state";
import {
  contextAttachmentKey,
  isTextContextAttachment,
  type ContextAttachment,
} from "./context-attachments";
import { renderContextChips, renderPendingQueueChip } from "./context-chip-renderer";
import { parseDroppedVaultPath } from "./drag-drop";
import { isImagePath } from "./image-attachments";
import { PromptEditState } from "./prompt-edit-state";
import { visibleCommands } from "./commands";
import { messageText } from "../agent/message-content";
import { restoreTurnAttachments } from "./edit-attachments";
import { autoGrow } from "./chat-layout";
import { showNotice } from "./notifications";

/** Minimal shape of Obsidian's internal (undocumented) drag manager. */
interface ObsidianDragManager {
  draggable?: { file?: unknown; files?: unknown[] } | null;
}

export interface ChatComposerDeps {
  app: App;
  service: () => AgentService;
  state: () => ChatTabWorkingState;
  isPreparing: () => boolean;
  inputEl: () => HTMLTextAreaElement;
  menu: () => AutocompleteMenu;
  chipsEl: () => HTMLElement;
  statusEl: () => HTMLElement;
  activeNotePath: () => string | null;
  setActiveNotePath: (path: string | null) => void;
  renderChips: () => void;
  syncChrome: () => void;
}

/** How long the "can't read images" notice shows; repeats inside it are dropped. */
const NO_IMAGES_NOTICE_MS = 5000;

/**
 * Owns composer editing, history recall, autocomplete, attachments, drop
 * handling, and the queued prompt. The view owns the DOM nodes; this class
 * owns the state and rules that drive them.
 */
export class ChatComposer {
  private lastNoImagesNoticeAt = Number.NEGATIVE_INFINITY;
  private activeQuery: AcQuery | null = null;
  private mentionCache: MentionCandidate[] | null = null;
  private autocompleteTimer: number | null = null;
  private pendingChipPreviewValue: string | null = null;
  private editingEl: HTMLElement | null = null;
  private readonly promptEdit = new PromptEditState();
  private editAttachmentKeys = new Set<string>();
  private editAddedAttachments: ContextAttachment[] = [];

  constructor(private readonly deps: ChatComposerDeps) {}

  get editIndex(): number | null {
    return this.promptEdit.index;
  }

  get isEditing(): boolean {
    return this.promptEdit.isEditing;
  }

  get pendingChipPreview(): string | null {
    return this.pendingChipPreviewValue;
  }

  /** Drop the cached mention list after the vault's file set changes. */
  invalidateMentionCache(): void {
    this.mentionCache = null;
  }

  /**
   * Debounced recompute for typing/caret events, so a fast typist (or a large
   * vault's mention scan) doesn't re-filter on every keystroke. Picking an item
   * calls {@link updateAutocomplete} directly for an instant reopen.
   */
  scheduleAutocomplete(): void {
    this.cancelAutocomplete();
    this.autocompleteTimer = window.setTimeout(() => {
      this.autocompleteTimer = null;
      this.updateAutocomplete();
    }, 120);
  }

  cancelAutocomplete(): void {
    if (this.autocompleteTimer !== null) {
      window.clearTimeout(this.autocompleteTimer);
      this.autocompleteTimer = null;
    }
  }

  /** Apply a pending recompute now, so Enter never picks from a list the text has outgrown. */
  flushAutocomplete(): void {
    if (this.autocompleteTimer === null) return;
    this.cancelAutocomplete();
    this.updateAutocomplete();
  }

  private updateAutocomplete(): void {
    const input = this.deps.inputEl();
    const text = input.value;
    const caret = input.selectionStart ?? text.length;
    const query = detectQuery(text, caret);
    if (!query) {
      this.activeQuery = null;
      this.deps.menu().hide();
      return;
    }
    this.activeQuery = query;
    this.deps.menu().show(
      suggest(query, {
        commands: visibleCommands(),
        skills: this.deps.service().getSkills(),
        files: query.kind === "mention" ? this.mentionCandidates() : [],
      }),
    );
  }

  /** Complete the chosen item. Returns true when it should also be submitted. */
  chooseAutocomplete(item: AcItem): boolean {
    if (!this.activeQuery) return false;
    const input = this.deps.inputEl();
    const runs = runsOnChoose(input.value, this.activeQuery, item);
    const result = resolve(input.value, this.activeQuery, item);
    input.value = result.text;
    autoGrow(input);
    input.setSelectionRange(result.caret, result.caret);
    input.focus();
    if (result.attach) this.addAttachment(result.attach);
    this.activeQuery = null;
    // Re-evaluate so e.g. completing "/skill " immediately offers the skill list.
    this.updateAutocomplete();
    return runs;
  }

  /** All notes and folders as mention candidates, cached until the vault changes. */
  private mentionCandidates(): MentionCandidate[] {
    if (this.mentionCache) return this.mentionCache;
    const candidates: MentionCandidate[] = [];
    for (const file of this.deps.app.vault.getAllLoadedFiles()) {
      if (file instanceof TFolder) {
        if (file.path && file.path !== "/") candidates.push({ path: file.path, type: "folder" });
      } else if (file instanceof TFile) {
        candidates.push({ path: file.path, type: "file", name: file.basename });
      }
    }
    this.mentionCache = candidates;
    return candidates;
  }

  /** Attachments restored from the edited turn that are still staged. */
  get editAttachments(): ContextAttachment[] {
    return this.deps.state().attachments.filter((entry) => this.editAttachmentKeys.has(contextAttachmentKey(entry)));
  }

  private editCancelEl(): HTMLElement | null {
    return this.deps.statusEl().parentElement?.querySelector<HTMLElement>(".agentic-chat-edit-cancel") ?? null;
  }

  /** Load a sent prompt back into the composer for rewriting. */
  beginEdit(index: number, displayText: string, el: HTMLElement): void {
    const service = this.deps.service();
    if (service.isStreaming() || service.isTurnInFlight?.() || this.deps.isPreparing()) {
      this.deps.statusEl().setText("Wait for the current turn to finish before editing.");
      return;
    }
    const input = this.deps.inputEl();
    // Re-clicking the turn already being edited must not reset the composer and
    // discard the user's in-progress changes.
    const edit = this.promptEdit.begin(index, input.value);
    if (!edit.started) return;
    const state = this.deps.state();
    // A second click on another bubble drops the chips added by the first edit.
    if (this.editAddedAttachments.length > 0) {
      const added = new Set(this.editAddedAttachments.map((entry) => contextAttachmentKey(entry)));
      state.attachments = state.attachments.filter((entry) => !added.has(contextAttachmentKey(entry)));
    }
    this.editAttachmentKeys.clear();
    this.editAddedAttachments = [];
    this.clearEditingHighlight();
    this.editingEl = el;
    el.addClass("is-editing");
    this.setComposerValue(displayText);
    // Editing a turn restores the attachments that went with it as chips.
    const message = service.getMessages()[index];
    if (message) {
      for (const entry of restoreTurnAttachments(messageText(message))) {
        const key = contextAttachmentKey(entry);
        this.editAttachmentKeys.add(key);
        if (!state.attachments.some((existing) => contextAttachmentKey(existing) === key)) {
          state.attachments.push(entry);
          this.editAddedAttachments.push(entry);
        }
      }
      this.deps.renderChips();
    }
    input.focus();
    input.setSelectionRange(displayText.length, displayText.length);
    this.deps.statusEl().setText(
      Platform.isMobile ? "Editing — Send to resend, Cancel to stop" : "Editing — Enter to resend, Esc to cancel",
    );
    this.editCancelEl()?.show();
  }

  /** Cancel an in-progress edit, restoring the draft the user had before editing. */
  cancelEditing(): void {
    this.endEditing(true);
  }

  /** The open edit as a function that reopens it, for a resend that did not start (A01-M6a). */
  snapshotEdit(): (() => void) | null {
    const { index, draft } = this.promptEdit;
    if (index === null) return null;
    const el = this.editingEl, keys = [...this.editAttachmentKeys], added = [...this.editAddedAttachments];
    return () => {
      if (!this.promptEdit.begin(index, draft).started) return;
      this.editAttachmentKeys = new Set(keys);
      this.editAddedAttachments = added;
      this.editingEl = el;
      el?.addClass("is-editing");
      this.deps.statusEl().setText("Editing — Enter to resend, Esc to cancel");
      this.editCancelEl()?.show();
    };
  }

  /** Clear editing state. `restoreDraft` puts back the pre-edit composer draft. */
  endEditing(restoreDraft: boolean): void {
    const edit = this.promptEdit.end(restoreDraft);
    if (!edit.ended) return;
    if (restoreDraft && this.editAddedAttachments.length > 0) {
      const added = new Set(this.editAddedAttachments.map((entry) => contextAttachmentKey(entry)));
      const state = this.deps.state();
      state.attachments = state.attachments.filter((entry) => !added.has(contextAttachmentKey(entry)));
      this.deps.renderChips();
    }
    this.editAttachmentKeys.clear();
    this.editAddedAttachments = [];
    this.clearEditingHighlight();
    if (edit.draftToRestore !== null) this.setComposerValue(edit.draftToRestore);
    this.deps.statusEl().setText("");
    this.editCancelEl()?.hide();
  }

  /** Set the composer text and notify input listeners (autocomplete) of the change. */
  setComposerValue(value: string): void {
    const input = this.deps.inputEl();
    input.value = value;
    input.dispatchEvent(new Event("input"));
  }

  /**
   * Set the composer value WITHOUT dispatching an input event, so history recall
   * doesn't reset its own navigation state. Places the caret at the end and hides
   * the autocomplete menu.
   */
  setComposerValueQuiet(value: string): void {
    const input = this.deps.inputEl();
    input.value = value;
    // No input event here (history recall, a restored steer), so the send
    // button state follows by hand (review of #406).
    this.deps.syncChrome();
    input.setSelectionRange(value.length, value.length);
    this.deps.menu().hide();
    autoGrow(input);
  }

  /** The toolbar's attach button: put `@` at the caret and open the note picker. */
  openMentionPicker(): void {
    const input = this.deps.inputEl();
    const start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? start;
    const before = input.value.slice(0, start);
    const spacer = before && !/\s$/.test(before) ? " " : "";
    input.value = `${before}${spacer}@${input.value.slice(end)}`;
    const caret = before.length + spacer.length + 1;
    input.focus();
    input.setSelectionRange(caret, caret);
    input.dispatchEvent(new Event("input"));
  }

  private clearEditingHighlight(): void {
    this.editingEl?.removeClass("is-editing");
    this.editingEl = null;
  }

  /** Record a submitted message, skipping consecutive duplicates, then reset navigation. */
  pushHistory(text: string): void {
    this.deps.state().history.record(text);
  }

  resetHistoryNav(): void {
    this.deps.state().history.resetNavigation();
  }

  /**
   * Cycle the composer through sent-message history. `direction` is -1 (older,
   * ArrowUp) or +1 (newer, ArrowDown). Only acts when the caret is on the edge
   * line in that direction, so arrow keys still move within a multi-line draft.
   * Returns true when it consumed the key.
   */
  recallHistory(direction: -1 | 1): boolean {
    if (this.promptEdit.isEditing) return false;
    const input = this.deps.inputEl();
    const result = this.deps.state().history.recall(direction, {
      value: input.value,
      selectionStart: input.selectionStart,
      selectionEnd: input.selectionEnd,
    });
    if (!result.handled) return false;
    if (result.value !== undefined) {
      this.setComposerValueQuiet(result.value);
      if (this.deps.state().queuedPromptArmed) this.deps.renderChips();
    }
    return true;
  }

  addAttachment(entry: ContextAttachment): void {
    // Image attachments only make sense for a vision-capable model.
    if (typeof entry === "string" && isImagePath(entry) && !this.deps.service().supportsImages()) {
      this.noticeNoImages("This model can't read images. Switch to a vision model to attach images.");
      return;
    }
    this.pushAttachment(entry);
  }

  /** Dedup-aware push; returns true when the attachment was newly added. The
   * multi-file drop path checks vision support itself (to aggregate the notice)
   * and routes through here, skipping the per-entry guard in addAttachment. */
  pushAttachment(entry: ContextAttachment): boolean {
    const key = contextAttachmentKey(entry);
    const attachments = this.deps.state().attachments;
    if (attachments.some((existing) => contextAttachmentKey(existing) === key)) return false;
    attachments.push(entry);
    this.deps.renderChips();
    return true;
  }

  /**
   * Recompute the active-note pointer target from the focused leaf.
   * Limited to Markdown notes — the active leaf can be an image/PDF/canvas, which would
   * be read as garbage UTF-8 and injected into the prompt.
   */
  syncActiveNote(): void {
    const options = { isIgnored: (path: string) => this.deps.service().isPathIgnored(path) };
    const file = this.deps.app.workspace.getActiveFile();
    this.privateNotePath = privateActiveNotePath(file, options);
    this.deps.setActiveNotePath(autoActiveNotePath(file, options));
    this.deps.renderChips();
  }

  /** The focused note when it is private: shown as a chip, never sent (U4 #11). */
  private privateNotePath: string | null = null;

  /** The active note the pointer names this turn, or null (none / already explicit / instruction file). */
  effectiveActiveNote(): string | null {
    const active = computeEffectiveActiveNote(this.activeNoteState());
    return active && isInstructionFilePath(active) ? null : active;
  }

  private activeNoteState(): ActiveNoteState {
    const state = this.deps.state();
    return {
      activePath: this.deps.activeNotePath(),
      explicit: state.attachments
        .filter((entry): entry is string => typeof entry === "string")
        .map((entry) => attachmentBasePath(entry)),
      selectedTextSources: state.attachments
        .filter(isTextContextAttachment)
        .map((entry) => entry.sourcePath)
        .filter((path): path is string => Boolean(path)),
    };
  }

  renderChips(): void {
    const state = this.deps.state();
    renderContextChips(
      this.deps.chipsEl(),
      {
        privateNotePath: this.privateNotePath,
        attachments: state.attachments,
      },
      {
        removeAttachment: (entry) => {
          const key = contextAttachmentKey(entry);
          state.attachments = state.attachments.filter((a) => contextAttachmentKey(a) !== key);
          this.renderChips();
        },
      },
    );
    if (state.queuedPromptArmed) {
      const text = this.deps.inputEl().value.trim();
      if (text) {
        renderPendingQueueChip(this.deps.chipsEl(), { text }, { cancel: () => this.cancelQueuedPrompt() });
      }
      this.pendingChipPreviewValue = text || null;
    } else {
      this.pendingChipPreviewValue = null;
    }
  }

  /**
   * Turn dropped notes/folders into context attachments instead of opening them.
   * Multi-select drops are supported — every dragged entry attaches at once. Only
   * real vault entries are intercepted; otherwise the drop falls through to Obsidian.
   */
  handleDrop(event: DragEvent): void {
    const entries = this.resolveDroppedEntries(event);
    if (!entries.length) return;
    event.preventDefault();
    event.stopPropagation();
    // Count vision-blocked images across the whole batch so we post one aggregated
    // notice instead of one toast per file (the single-entry addAttachment path
    // still self-notifies for non-drop attachers).
    let skippedImages = 0;
    for (const entry of entries) {
      const path = entry instanceof TFolder ? `${FOLDER_PREFIX}${entry.path}` : entry.path;
      if (isImagePath(path) && !this.deps.service().supportsImages()) {
        skippedImages++;
        continue;
      }
      this.pushAttachment(path);
    }
    if (skippedImages > 0) {
      this.noticeNoImages(
        skippedImages === 1
          ? "This model can't read images. Switch to a vision model to attach images."
          : `${skippedImages} images skipped — this model can't read images. Switch to a vision model.`,
      );
    }
  }

  /** One "can't read images" notice at a time: repeated drops must not stack a toast each. */
  private noticeNoImages(message: string): void {
    const now = Date.now();
    if (now - this.lastNoImagesNoticeAt < NO_IMAGES_NOTICE_MS) return;
    this.lastNoImagesNoticeAt = now;
    showNotice(message, NO_IMAGES_NOTICE_MS);
  }

  /**
   * Resolve a drop to the vault files/folders it carries. Obsidian's file-explorer
   * and editor drags no longer put an `obsidian://` URL on the dataTransfer, so we
   * first ask the internal drag manager for the entries being dragged (a single
   * `file` or a multi-select `files` array), then fall back to parsing a path/URL
   * out of the drop payload (external or older drags, single entry only).
   */
  private resolveDroppedEntries(event: DragEvent): Array<TFile | TFolder> {
    const dragManager = (this.deps.app as unknown as { dragManager?: ObsidianDragManager }).dragManager;
    const dragged = dragManager?.draggable;
    const candidates: unknown[] = [];
    if (dragged?.file) candidates.push(dragged.file);
    if (Array.isArray(dragged?.files)) candidates.push(...dragged.files);
    const fromDrag = candidates.filter(
      (entry): entry is TFile | TFolder => entry instanceof TFile || entry instanceof TFolder,
    );
    if (fromDrag.length) return fromDrag;

    const data =
      event.dataTransfer?.getData("text/plain") || event.dataTransfer?.getData("text/uri-list") || "";
    const path = parseDroppedVaultPath(data, this.deps.app.vault.getName());
    if (!path) return [];
    const file = this.deps.app.vault.getAbstractFileByPath(path);
    return file instanceof TFile || file instanceof TFolder ? [file] : [];
  }

  queueComposerPrompt(): void {
    this.deps.state().queuedPromptArmed = true;
    this.deps.statusEl().setText("Queued. It sends when this turn ends.");
    this.deps.renderChips();
    this.deps.syncChrome();
  }

  /** Un-arm a queued prompt, keeping the draft in the composer for editing. */
  cancelQueuedPrompt(): void {
    if (!this.deps.state().queuedPromptArmed) return;
    this.clearQueuedPrompt();
    this.deps.inputEl().focus();
  }

  /** Drop the queued state without moving focus (session changes keep the draft). */
  clearQueuedPrompt(): void {
    if (!this.deps.state().queuedPromptArmed) return;
    this.deps.state().queuedPromptArmed = false;
    this.deps.statusEl().setText("");
    this.deps.renderChips();
    this.deps.syncChrome();
  }
}
