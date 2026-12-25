import type { AgentEvent, AgentMessage } from "@earendil-works/pi-agent-core";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { App } from "obsidian";
import type { AgentService } from "../agent/agent-service";
import type { ChatTab } from "./chat-tabs";
import type { ChatTabWorkingState, StagedPromptContext } from "./chat-tab-state";
import { stagePromptContext } from "./chat-tab-state";
import { isBareMention, parseInlineInstruction, resolveComposerAction, restoreUndeliveredText, type ComposerSubmitSource } from "./composer-input";
import { assemblePrompt, sentUserText } from "../agent/prompt-context";
import { buildPromptContext, loadImageAttachments as loadContextImageAttachments } from "./context-builder";
import type { ContextAttachment } from "./context-attachments";
import { errorMessage } from "../utils/errors";
import { toolResultText } from "../agent/message-content";
import { safeJson } from "./format";
import type { TranscriptView } from "./transcript-view";
import { autoGrow } from "./chat-layout";
import { retryLastTurn } from "./retry-turn";
import { unsentImageChips } from "./unsent-image-chips";
import { turnImages } from "./edit-attachments";
import { chatMessages } from "./chat-history";

/**
 * The user text the model still holds, for context dedupe. An edit keeps the
 * history before `keepMessages`. A cut above the compaction line drops that
 * summary: with no older one the model reads all kept messages again, else
 * nothing is known to stay. A due automatic compaction folds the copies away.
 */
function sentTextFor(service: ChatTab["service"], keepMessages: number | undefined): string | undefined {
  if (service.isAutoCompactionDue?.()) return undefined;
  if (keepMessages === undefined) return sentUserText(service.getMessages(), service.queuedUserTexts());
  const transcript = service.getChatTranscript?.();
  let from = transcript?.contextStartIndex ?? 0;
  if (keepMessages < from) {
    if (transcript?.items.filter((item) => item.kind === "compaction").length !== 1) return undefined;
    from = 0;
  }
  return sentUserText(chatMessages(service).slice(from, keepMessages), service.queuedUserTexts());
}

export interface ChatTurnComposerPort {
  queueComposerPrompt(): void;
  pushHistory(text: string): void;
  clearQueuedPrompt(): void;
  endEditing(restoreDraft: boolean): void;
  snapshotEdit?(): (() => void) | null;
  readonly editAttachments?: ContextAttachment[];
  /** Restore text through the composer (chrome sync, caret, autogrow), never by writing the field directly (#579). */
  setComposerValueQuiet(value: string): void;
  readonly editIndex: number | null;
}

export interface ChatTurnChromePort {
  setRunning(running: boolean): void;
  notifyTurnComplete(): void;
}

export interface ChatTurnDeps {
  app: App;
  service: () => AgentService;
  activeTab: () => ChatTab;
  state: () => ChatTabWorkingState;
  isLiveTab: (tab: ChatTab) => boolean;
  /** True while the saved tabs restore after a reload; a send waits. */
  isRestoring: () => boolean;
  inputEl: () => HTMLTextAreaElement;
  statusEl: () => HTMLElement;
  transcript: () => TranscriptView;
  chrome: () => ChatTurnChromePort;
  composer: () => ChatTurnComposerPort;
  clearEmptyState: () => void;
  effectiveActiveNote: () => string | null;
  handleSlashCommand: (raw: string) => Promise<boolean>;
  sendPrompt: (text: string) => Promise<void>;
  renderErrorMessage: (message: string) => void;
  renderOutgoingUserMessage: (text: string, attachments: ContextAttachment[], images?: ImageContent[], editIndex?: number) => (() => void) | void;
  renderTranscript: (messages: AgentMessage[]) => void;
  showServiceError: () => void;
  /** Offer the saved profiles for the chat on screen. */
  pickProfile: () => void;
  scrollToBottom: (options?: { force?: boolean }) => void;
  renderChips: () => void;
  syncChrome: () => void;
}

/**
 * Owns the prompt pipeline: submit, queue/steer, send, retry, edit-and-resend,
 * and the agent event switch that ends in the transcript and chrome.
 */
export class ChatTurn {
  constructor(private readonly deps: ChatTurnDeps) {}

  /**
   * Per tab (one ChatTurn serves every tab of the view). `owner` is the send that is preparing its
   * prompt (before the service marks a turn in flight), or null; a dispatch clears it only while it
   * still owns it, so a steer or an older send cannot clear a newer send's guard. `stops` counts Stop
   * presses: a send or steer that started preparing before one must not start after it.
   */
  private readonly prep = new WeakMap<object, { owner: symbol | null; stops: number }>();
  /** One Ask again per tab state at a time, including while its failed-turn rewind is landing. */
  private readonly retrying = new WeakSet<object>();

  isPreparing(): boolean { return this.prepOf(this.deps.state()).owner !== null; }

  private prepOf(state: object): { owner: symbol | null; stops: number } {
    let entry = this.prep.get(state);
    if (!entry) {
      entry = { owner: null, stops: 0 };
      this.prep.set(state, entry);
    }
    return entry;
  }

  async submit(source: ComposerSubmitSource): Promise<void> {
    const composer = this.deps.composer();
    const input = this.deps.inputEl();
    const service = this.deps.service();
    // (autocomplete handles its own hide; the view calls cancel before submit)
    const text = input.value.trim();
    if (isBareMention(text)) return;
    // Right after a reload the saved tabs still restore; a send now would hit a tab they replace. Keep the draft.
    if (this.deps.isRestoring()) {
      this.deps.statusEl().setText("Restoring your conversations — send again in a moment.");
      return;
    }

    // One decision for Enter, the toolbar button, the queue action, and steering.
    // The toolbar button queues while a turn is still preparing, matching its chrome state.
    const action = resolveComposerAction(source, service.isStreaming() || (source === "button" && service.isTurnInFlight()));
    // A subagent's report started a turn meanwhile: an edit replaces a sent message, so it can neither steer nor queue.
    if (action !== "send" && composer.editIndex !== null) {
      this.deps.statusEl().setText("Wait for the agent to finish, then send your edit.");
      return;
    }
    switch (action) {
      case "queue":
        composer.queueComposerPrompt();
        return;
      case "steer":
        if (parseInlineInstruction(text) !== null) {
          this.deps.renderErrorMessage("Wait for the agent to finish before saving a standing instruction.");
          return;
        }
        // A command cannot steer a turn: it waits, and runs when the turn ends.
        if (text.startsWith("/")) {
          composer.queueComposerPrompt();
          return;
        }
        composer.pushHistory(text);
        input.value = "";
        autoGrow(input);
        await this.steerActiveTurn(text);
        return;
      case "send":
        break;
    }

    // The guard closes the window between "not streaming" and "prompt started": the service
    // flips its flag only when the run starts, so a send that is still preparing counts too.
    // It runs before the edit state is cleared: a refused submit keeps the edit.
    if (service.isTurnInFlight() || this.prepOf(this.deps.state()).owner !== null) {
      this.deps.statusEl().setText("A turn is already starting — wait for it to finish, then send again.");
      return;
    }

    const editIndex = composer.editIndex, editAttachments = editIndex !== null ? composer.editAttachments : undefined;
    const resumeEdit = editIndex !== null ? composer.snapshotEdit?.() ?? null : null;
    composer.endEditing(false);

    composer.pushHistory(text);
    await this.deliver(text, editIndex, editAttachments, resumeEdit);
  }

  /**
   * The one place that decides what composer text is: a standing instruction, a
   * slash command, or a prompt. A typed send and a queued send both end here.
   */
  private async deliver(text: string, editIndex: number | null, editAttachments?: ContextAttachment[], resumeEdit?: (() => void) | null): Promise<void> {
    if (isBareMention(text)) return;
    const input = this.deps.inputEl();
    input.value = "";
    autoGrow(input);
    // An edit rewrites a sent turn: its text is a prompt, even when it starts with "/" or "#".
    if (editIndex !== null) { await this.editAndResend(editIndex, text, this.deps.activeTab(), editAttachments, resumeEdit); return; }
    if (text === "#") {
      this.deps.renderErrorMessage("Add instruction text after #.");
      return;
    }
    const instruction = parseInlineInstruction(text);
    if (instruction !== null) {
      await this.captureInlineInstruction(instruction);
      return;
    }
    if (text.startsWith("/") && (await this.deps.handleSlashCommand(text))) return;
    await this.deps.sendPrompt(text);
  }

  /** Stop the turn and cancel the composer hold, keeping the draft for a new send. */
  stopActiveTurn(): void {
    // A held draft must not auto-send after a stop. The text stays in the
    // composer so the next Enter sends it as a replacement turn.
    this.deps.composer().clearQueuedPrompt();
    this.prepOf(this.deps.state()).stops += 1;
    this.deps.service().abort();
  }

  async flushQueuedPromptIfReady(): Promise<void> {
    const service = this.deps.service();
    const state = this.deps.state();
    // A swap may notify listeners while it is still activating. Flushing then
    // would send the old draft into the session that is being installed.
    const swapState = service.getSessionSwapState();
    if (swapState !== "idle" && swapState !== "live") return;
    // Disarming before the first await is the re-entrancy guard. A second flag
    // held for the whole turn left a message queued during that turn stuck.
    // A send that is still preparing keeps the queue armed: its turn end flushes it.
    if (!state.queuedPromptArmed || service.isTurnInFlight() || this.prepOf(state).owner !== null) return;
    const input = this.deps.inputEl();
    const text = input.value.trim();
    state.queuedPromptArmed = false;
    this.deps.renderChips();
    if (!text) {
      this.deps.syncChrome();
      return;
    }
    try {
      this.deps.composer().pushHistory(text);
      await this.deliver(text, null);
    } finally {
      this.deps.renderChips();
      this.deps.syncChrome();
    }
  }

  /** Send the edit in place of the turn at `index` and everything after it. */
  async editAndResend(index: number, text: string, boundTab?: ChatTab, editAttachments?: ContextAttachment[], resumeEdit?: (() => void) | null): Promise<void> {
    const tab = boundTab ?? this.deps.activeTab();
    const rewind = { index, done: false };
    // Chips staged for the next message are not part of the rewritten turn: they stay staged.
    await this.dispatchPrompt(text, "send", { withChips: false, tab, attachments: editAttachments, rewind });
    // Nothing was rewound, so the returned text must still replace that turn (A01-M6a).
    if (!rewind.done && this.deps.isLiveTab(tab)) resumeEdit?.();
  }

  /**
   * The step of a resend that cannot be undone, so it runs after everything that can
   * still stop the send (A01-M6b). Resolves with the rewound session token.
   */
  private async rewindForResend(tab: ChatTab, preparedToken: number, rewind?: { index: number; done: boolean }): Promise<number | null> {
    if (!rewind) return preparedToken;
    const service = tab.service;
    const blocked = service.promptBlockReason();
    if (blocked) {
      this.deps.renderErrorMessage(blocked);
      return null;
    }
    const nextToken = await service.truncateMessages(rewind.index);
    // A tab switch or session change during the rewind must not send the edit into another conversation (A01-M6c).
    if (this.deps.activeTab() !== tab || service.getSessionToken() !== nextToken) {
      service.reportSessionChanged(); this.deps.showServiceError(); return null;
    }
    if (this.deps.isLiveTab(tab)) this.deps.renderTranscript(service.getMessages());
    this.deps.clearEmptyState();
    rewind.done = true;
    return nextToken;
  }

  /**
   * Build the prompt and images for `tab`, bound to the session that was active
   * at the start. Returns null when the tab stopped being the live one or its
   * session changed during the awaits.
   */
  private async preparePromptSend(
    tab: ChatTab,
    staged: StagedPromptContext,
    text: string,
    keepMessages?: number,
  ): Promise<{ prompt: string; images: ImageContent[]; sessionToken: number; unsent: string[] } | null> {
    const service = tab.service;
    const app = this.deps.app;
    // A fresh tab has no session yet. Create/continue it before sampling the
    // token, otherwise the token changes during this same send and the guard
    // falsely rejects a valid first prompt.
    await service.initialize();
    // Context building and image encoding can take seconds. Bind the send to
    // the session that is active now so a swap during those awaits cannot
    // route the prompt into a different session.
    const sessionToken = service.getSessionToken();
    const stillBound = (): boolean => {
      if (!this.deps.isLiveTab(tab)) return false;
      if (service.getSessionToken() !== sessionToken) {
        service.reportSessionChanged();
        this.deps.showServiceError();
        return false;
      }
      return true;
    };
    if (!stillBound()) return null;
    const context = await buildPromptContext({
      app,
      attachments: staged.attachments,
      activeNotePath: staged.autoPath,
      isPathIgnored: (path) => service.isPathIgnored(path),
      sentText: sentTextFor(service, keepMessages),
    });
    if (!stillBound()) return null;
    const prompt = assemblePrompt(context, text);
    // Image attachments ride as multimodal content parts, not text context.
    // One reading of the model's support decides both what is loaded and what the user is told.
    const supportsImages = service.supportsImages();
    const added = await loadContextImageAttachments({ app, attachments: staged.attachments, supportsImages });
    if (!stillBound()) return null;
    const original = keepMessages === undefined ? [] : turnImages(chatMessages(service)[keepMessages]);
    const images = supportsImages ? [...original, ...added.filter((image) => !original.some((kept) => kept.data === image.data))] : added;
    const unsent = supportsImages ? [] : [...original.map(() => "an image of the edited message"), ...unsentImageChips(app, staged.attachments)];
    return { prompt, images, sessionToken, unsent };
  }

  async sendPrompt(text: string): Promise<void> {
    await this.dispatchPrompt(text, "send");
  }

  async steerActiveTurn(text: string): Promise<void> {
    await this.dispatchPrompt(text, "steer");
  }

  /** The context of one send: the tab's chips, or the ones an edit brought, or none. */
  private stageFor(tab: ChatTab, options: { withChips?: boolean; attachments?: ContextAttachment[] }): StagedPromptContext {
    const staged = stagePromptContext(tab.state, this.deps.effectiveActiveNote());
    if (options.attachments !== undefined) staged.attachments = [...options.attachments]; else if (options.withChips === false) staged.attachments = [];
    return staged;
  }

  /**
   * One pipeline for a new turn ("send") and for text queued into the running
   * turn ("steer"): stage context from the active tab, build the prompt (the
   * dedupe reads the session's own messages), and hand it to the service.
   */
  private async dispatchPrompt(text: string, kind: "send" | "steer", options: { withChips?: boolean; tab?: ChatTab; attachments?: ContextAttachment[]; rewind?: { index: number; done: boolean } } = {}): Promise<void> {
    const tab = options.tab ?? this.deps.activeTab();
    const service = tab.service;
    const staged = this.stageFor(tab, options);
    this.deps.clearEmptyState();
    let accepted = false;
    const prep = this.prepOf(tab.state);
    const stopsBefore = prep.stops;
    const owner = kind === "send" ? Symbol("send") : null;
    if (owner) prep.owner = owner;
    try {
      const prepared = await this.preparePromptSend(tab, staged, text, options.rewind?.index);
      if (!prepared) return;
      // A Stop pressed while this was preparing cancels it: the text goes back to the composer.
      if (prep.stops !== stopsBefore) return;
      const sessionToken = await this.rewindForResend(tab, prepared.sessionToken, options.rewind);
      if (sessionToken === null) return;
      // Chips are send-only: they leave the composer once the model run takes them.
      const sent = (waitingReports = 0): void => {
        // From here the service's own in-flight flag guards the next send.
        if (owner && prep.owner === owner) prep.owner = null;
        // The bubble renders only on acceptance (#579): a blocked send (no key, spend cap,
        // session changed) must leave no bubble and no pending slot in the transcript counter.
        // Only what the user attached shows in the bubble; the active-note pointer is not an attachment.
        // Render before marking acceptance: a render failure leaves the send unaccepted, so the
        // text restores in the finally below instead of vanishing with a turn that never ran.
        if (kind === "send" && this.deps.isLiveTab(tab)) this.deps.renderOutgoingUserMessage(text, staged.attachments, prepared.images, chatMessages(service).length + waitingReports);
        // The retry snapshot is what was really sent, so only an accepted send records it, and only
        // after the render above: a send that restores its text must not leave a snapshot behind.
        tab.state.lastSentPrompt = prepared.prompt;
        tab.state.lastSentDisplay = text;
        accepted = true;
        if (kind === "steer" && staged.attachments.length > 0) tab.state.steeredAttachments.push({ prompt: prepared.prompt.trim(), attachments: staged.attachments });
        tab.state.attachments = tab.state.attachments.filter((entry) => !staged.attachments.includes(entry));
        if (this.deps.isLiveTab(tab)) this.deps.renderChips();
        // The model cannot read images (switched after attaching): say so, the text still went.
        if (prepared.unsent.length > 0 && this.deps.isLiveTab(tab)) {
          this.deps.renderErrorMessage(`Image not sent: ${prepared.unsent.join(", ")}. The current model cannot read images, so only the text was sent.`);
        }
      };
      if (kind === "send") {
        // A send attempt repins the transcript (#579): the scroll follows the intent, while the
        // bubble above follows acceptance, so a blocked send shows the error, not a stale bubble.
        this.deps.scrollToBottom({ force: true });
        await service.sendPrompt(prepared.prompt, prepared.images, sessionToken, sent);
      } else {
        this.deps.statusEl().setText("Queued for the active turn.");
        await service.steerPrompt(prepared.prompt, prepared.images, sessionToken, sent);
      }
      if (!this.deps.isLiveTab(tab)) return;
    } catch (error) {
      if (!this.deps.isLiveTab(tab)) return;
      // A failure while preparing (storage, vault read) is shown, not left as a silent rejection.
      this.deps.renderErrorMessage(errorMessage(error));
      return;
    } finally {
      if (owner && prep.owner === owner) prep.owner = null;
      if (!accepted) this.handBackUnsent(tab, text, kind === "send" && prep.stops === stopsBefore);
    }
    this.deps.showServiceError();
  }

  /** Nothing was sent: the text goes back, and a chat whose profile is gone or has no key offers the others (#673). Not after a Stop. */
  private handBackUnsent(tab: ChatTab, text: string, offerProfiles: boolean): void {
    this.restoreUnsentText(tab, text);
    if (offerProfiles && this.deps.isLiveTab(tab) && tab.service.getActiveProfile().lost) this.deps.pickProfile();
  }

  /** A send that did not start (no key, spend cap, session changed) keeps its chips and its text too. */
  private restoreUnsentText(tab: ChatTab, text: string): void {
    if (!this.deps.isLiveTab(tab)) {
      // The tab is in the background: park the text in its own draft, so a
      // blocked send after a tab switch does not lose what deliver() cleared.
      const parked = restoreUndeliveredText(tab.state.draft, [text]);
      if (parked !== null) tab.state.draft = parked;
      return;
    }
    // Text typed while the send prepared stays: the blocked text goes in front of it.
    const typed = this.deps.inputEl().value;
    this.deps.composer().setComposerValueQuiet(typed.trim() === "" ? text : (restoreUndeliveredText("", [text, typed]) ?? typed));
  }

  /** Re-run the last user turn (or the bound failed turn for `messageId`). */
  async retryLast(messageId?: number): Promise<void> {
    const state = this.deps.state();
    if (this.retrying.has(state)) {
      this.deps.statusEl().setText("Wait for the current turn to finish before asking again.");
      return;
    }
    this.retrying.add(state);
    try {
      await retryLastTurn(this.deps, () => this.prepOf(state).owner !== null, messageId);
    } finally {
      this.retrying.delete(state);
    }
  }

  async captureInlineInstruction(instruction: string): Promise<void> {
    this.deps.clearEmptyState();
    const release = this.deps.renderOutgoingUserMessage(`# ${instruction}`, []);
    try {
      await this.deps.service().invokeInstruction(instruction);
    } finally {
      release?.();
    }
    this.deps.showServiceError();
  }

  handleAgentEvent(event: AgentEvent): void {
    const transcript = this.deps.transcript();
    switch (event.type) {
      case "agent_start":
        this.deps.clearEmptyState();
        transcript.beginRun();
        this.deps.chrome().setRunning(true);
        break;
      case "message_start":
        if (event.message.role === "assistant") transcript.beginAssistantMessage();
        break;
      case "message_update":
        transcript.applyStreamDelta(event.assistantMessageEvent);
        break;
      case "message_end": {
        if (event.message.role === "user") transcript.endUserMessage(event.message);
        if (event.message.role === "assistant") {
          const index = chatMessages(this.deps.service()).lastIndexOf(event.message);
          transcript.finalizeBubble(event.message, index >= 0 ? index : undefined);
        }
        break;
      }
      case "tool_execution_start":
        transcript.startStep(event.toolCallId, event.toolName, safeJson(event.args));
        break;
      case "tool_execution_update":
        transcript.ensureBubble().updateStep(event.toolCallId, event.partialResult);
        break;
      case "tool_execution_end": {
        // A rule blocked the call, or Auto allowed it, with no card: its row says so, as replay will.
        const record = this.deps.service().approvalRecords().get(event.toolCallId);
        if (record === "blocked" || record === "auto") transcript.recordApprovalOutcome(event.toolCallId, record);
        transcript.ensureBubble().endStep(
          event.toolCallId,
          toolResultText(event.result),
          event.isError,
          event.result,
        );
        transcript.addToolResultUsage((event.result as { details?: unknown } | undefined)?.details);
        break;
      }
      case "agent_end":
        transcript.endRun();
        this.deps.chrome().setRunning(false);
        this.deps.statusEl().setText("");
        this.deps.syncChrome();
        this.deps.chrome().notifyTurnComplete();
        break;
      default:
        break;
    }
    this.deps.scrollToBottom();
  }
}

