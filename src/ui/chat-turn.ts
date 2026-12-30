import type { AgentEvent, AgentMessage } from "@earendil-works/pi-agent-core";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { App } from "obsidian";
import type { AgentService } from "../agent/agent-service";
import type { ChatTab } from "./chat-tabs";
import type { ChatTabWorkingState, QueuedMessage, StagedPromptContext } from "./chat-tab-state";
import { stagePromptContext } from "./chat-tab-state";
import { isBareMention, parseInlineInstruction, resolveComposerAction, type ComposerSubmitSource } from "./composer-input";
import { assemblePrompt, sentUserText } from "../agent/prompt-context";
import { buildPromptContext, loadImageAttachments as loadContextImageAttachments } from "./context-builder";
import type { ContextAttachment } from "./context-attachments";
import { errorMessage } from "../utils/errors";
import { TabPrepTracker } from "./ownership";
import { toolResultText } from "../agent/message-content";
import { safeJson } from "./format";
import type { TranscriptView } from "./transcript-view";
import { autoGrow } from "./chat-layout";
import { QUEUE_RETURNED_STATUS, takeBackQueued } from "./queued-messages";
import { retryLastTurn } from "./retry-turn";
import { unsentImageChips } from "./unsent-image-chips";
import { turnImages } from "./edit-attachments";
import { chatMessages, messageBranchIndex, nextUserMessageIndex } from "./chat-history";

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
  /** Empty the queue: its texts and chips go back to the composer. */
  clearQueuedPrompt(): void;
  endEditing(restoreDraft: boolean): void;
  snapshotEdit?(): (() => void) | null;
  readonly editAttachments?: ContextAttachment[];
  /** Restore text through the composer (chrome sync, caret, autogrow), never by writing the field directly (#579). */
  setComposerValueQuiet(value: string): void;
  readonly editIndex: number | null;
  readonly editSessionToken?: number | null;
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

  /** Per-tab prompt preparation ownership and Stop generations. */
  private readonly prep = new TabPrepTracker();
  /** A queued message is on its way: the next one waits, also behind a command that starts no turn. */
  private readonly flushing = new WeakSet<object>();
  /** Takes away the early bubble of the send that still prepares, per tab state. */
  private readonly sending = new WeakMap<object, () => void>();
  /** One Ask again per tab state at a time, including while its failed-turn rewind is landing. */
  private readonly retrying = new WeakSet<object>();

  isPreparing(): boolean { return this.prep.isActive(this.deps.state()); }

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
        // It waits for the next turn, but Auto must not run a change right after "wait, not that note".
        service.noteUserInput?.();
        composer.queueComposerPrompt();
        return;
      case "steer":
        if (parseInlineInstruction(text) !== null) {
          this.deps.renderErrorMessage("Wait for the agent to finish before saving a standing instruction.");
          return;
        }
        // A command cannot steer a turn: it waits, and runs when the turn ends.
        if (text.startsWith("/")) {
          service.noteUserInput?.();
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
    if (service.isTurnInFlight() || this.prep.isActive(this.deps.state())) {
      this.deps.statusEl().setText("A turn is already starting — wait for it to finish, then send again.");
      return;
    }

    const editIndex = composer.editIndex, editAttachments = editIndex !== null ? composer.editAttachments : undefined, editToken = editIndex !== null ? (composer.editSessionToken ?? undefined) : undefined;
    const resumeEdit = editIndex !== null ? composer.snapshotEdit?.() ?? null : null;
    composer.endEditing(false);

    composer.pushHistory(text);
    input.value = "";
    autoGrow(input);
    // An edit rewrites a sent turn: its text is a prompt, even when it starts with "/" or "#".
    if (editIndex !== null) await this.editAndResend(editIndex, text, this.deps.activeTab(), editAttachments, resumeEdit, editToken);
    else await this.deliver(text);
  }

  /**
   * The one place that decides what composer text is: a standing instruction, a
   * slash command, or a prompt. A typed send and a queued send both end here;
   * a queued one brings its own chips, and leaves the composer as it is.
   */
  private async deliver(text: string, queued?: QueuedMessage): Promise<void> {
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
    if (queued) await this.dispatchPrompt(text, "send", { attachments: queued.attachments, queued });
    else await this.deps.sendPrompt(text);
  }

  /** Stop the turn; the queued messages go back to the composer. */
  stopActiveTurn(): void {
    // A queued message must not auto-send after a stop. The next Enter sends
    // the returned text as a replacement turn.
    this.deps.composer().clearQueuedPrompt();
    this.sending.get(this.deps.state())?.();
    this.prep.cancel(this.deps.state());
    this.deps.service().abort();
  }

  /** Send the oldest queued message once nothing runs. Each one is a turn of its own. */
  async flushQueuedPromptIfReady(): Promise<void> {
    const service = this.deps.service();
    const state = this.deps.state();
    // A swap may notify listeners while it is still activating. Flushing then
    // would send the queued message into the session that is being installed.
    const swapState = service.getSessionSwapState();
    if (swapState !== "idle" && swapState !== "live") return;
    // A send that is still preparing keeps the queue: its turn end flushes it.
    if (state.queued.length === 0 || this.flushing.has(state) || service.isTurnInFlight() || this.prep.isActive(state)) return;
    // The turn before it failed or hit the spend cap: the user decides what goes next.
    if (service.getError()) {
      this.deps.composer().clearQueuedPrompt();
      this.deps.statusEl().setText(QUEUE_RETURNED_STATUS);
      return;
    }
    const [next] = state.queued.splice(0, 1);
    this.flushing.add(state);
    this.deps.renderChips();
    try {
      await this.deliver(next.text, next);
    } finally {
      this.flushing.delete(state);
      this.deps.renderChips();
      this.deps.syncChrome();
    }
    // The turn's own end came while this one still held the queue.
    await this.flushQueuedPromptIfReady();
  }

  /** Send the edit in place of the turn at `index` and everything after it. */
  async editAndResend(index: number, text: string, boundTab?: ChatTab, editAttachments?: ContextAttachment[], resumeEdit?: (() => void) | null, editToken?: number): Promise<void> {
    const tab = boundTab ?? this.deps.activeTab();
    const rewind = { index, done: false, token: editToken };
    // Chips staged for the next message are not part of the rewritten turn: they stay staged.
    await this.dispatchPrompt(text, "send", { withChips: false, tab, attachments: editAttachments, rewind });
    // Nothing was rewound, so the returned text must still replace that turn (A01-M6a).
    if (!rewind.done && this.deps.isLiveTab(tab)) resumeEdit?.();
  }

  /**
   * The step of a resend that cannot be undone, so it runs after everything that can
   * still stop the send (A01-M6b). Resolves with the rewound session token.
   */
  private async rewindForResend(tab: ChatTab, preparedToken: number, rewind?: { index: number; done: boolean; token?: number }): Promise<number | null> {
    if (!rewind) return preparedToken;
    const service = tab.service;
    if (service.isTurnInFlight?.() || service.isStreaming?.()) { this.deps.renderErrorMessage("Wait for the current turn to finish before editing a message."); return null; }
    const blocked = service.promptBlockReason();
    if (blocked) {
      this.deps.renderErrorMessage(blocked);
      return null;
    }
    const nextToken = rewind.token !== undefined ? await service.truncateMessages(rewind.index, rewind.token) : await service.truncateMessages(rewind.index);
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
    expectedToken?: number,
  ): Promise<{ prompt: string; images: ImageContent[]; sessionToken: number; unsent: string[] } | null> {
    const service = tab.service;
    const app = this.deps.app;
    if (expectedToken !== undefined && service.getSessionToken() !== expectedToken) { service.reportSessionChanged(); this.deps.showServiceError(); return null; }
    await service.initialize();
    const sessionToken = expectedToken ?? service.getSessionToken();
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
  private stageFor(tab: ChatTab, options: { withChips?: boolean; attachments?: ContextAttachment[]; queued?: QueuedMessage }): StagedPromptContext {
    const noted = options.queued?.activeNote;
    const staged = stagePromptContext(tab.state, noted === undefined ? this.deps.effectiveActiveNote() : noted);
    if (options.attachments !== undefined) staged.attachments = [...options.attachments]; else if (options.withChips === false) staged.attachments = [];
    return staged;
  }

  /**
   * One pipeline for a new turn ("send") and for text queued into the running
   * turn ("steer"): stage context from the active tab, build the prompt (the
   * dedupe reads the session's own messages), and hand it to the service.
   */
  private async dispatchPrompt(text: string, kind: "send" | "steer", options: { withChips?: boolean; tab?: ChatTab; attachments?: ContextAttachment[]; queued?: QueuedMessage; rewind?: { index: number; done: boolean; token?: number } } = {}): Promise<void> {
    const tab = options.tab ?? this.deps.activeTab();
    const service = tab.service;
    const endPreparing = service.beginPreparingUserInput?.() ?? (() => undefined);
    if (!service.beginPreparingUserInput) service.noteUserInput?.();
    const staged = this.stageFor(tab, options);
    this.deps.clearEmptyState();
    // Preparing connects to every MCP server, which can take a second: the message shows at once
    // and gives way to the accepted one, or goes back to the composer (#579).
    const dropSending = kind === "send" && !options.rewind && this.deps.isLiveTab(tab) ? this.deps.transcript()?.renderOutgoingUserMessage?.(text, staged.attachments, undefined, false) : undefined;
    if (dropSending) this.sending.set(tab.state, dropSending);
    let accepted = false;
    const lease = this.prep.acquire(tab.state, kind === "send");
    try {
      const prepared = await this.preparePromptSend(tab, staged, text, options.rewind?.index, options.rewind?.token);
      if (!prepared || lease.isCancelled()) return;
      const sessionToken = await this.rewindForResend(tab, prepared.sessionToken, options.rewind);
      if (sessionToken === null || lease.isCancelled()) return;
      // Chips are send-only: they leave the composer once the model run takes them.
      const sent = (waitingReports = 0, acceptedKind: "send" | "steer" = kind): void => {
        // From here the service's own in-flight flag guards the next send.
        endPreparing();
        lease.release();
        dropSending?.();
        if (acceptedKind === "send" && this.deps.isLiveTab(tab)) this.deps.renderOutgoingUserMessage(text, staged.attachments, prepared.images, nextUserMessageIndex(service) + waitingReports);
        if (acceptedKind === "send") { tab.state.lastSentPrompt = prepared.prompt; tab.state.lastSentDisplay = text; }
        accepted = true;
        if (acceptedKind === "steer" && staged.attachments.length > 0) tab.state.steeredAttachments.push({ prompt: prepared.prompt.trim(), attachments: staged.attachments });
        // A queued message brought its own chips: the ones in the composer belong to the next draft.
        if (!options.queued) tab.state.attachments = tab.state.attachments.filter((entry) => !staged.attachments.includes(entry));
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
      dropSending?.();
      endPreparing();
      lease.release();
      // Other chips never left the composer; a queued message brings its own back.
      if (!accepted) this.handBackUnsent(tab, { text, attachments: options.queued ? staged.attachments : [] }, kind, lease.isCancelled());
    }
    this.deps.showServiceError();
  }

  /**
   * Nothing was sent (no key, spend cap, session changed): the text goes back above what was typed
   * meanwhile. A new turn that did not start gives back the queue behind it too. A chat whose
   * profile is gone or has no key offers the others (#673), but not after a Stop.
   */
  private handBackUnsent(tab: ChatTab, unsent: QueuedMessage, kind: "send" | "steer", cancelled: boolean): void {
    const live = this.deps.isLiveTab(tab);
    const messages = kind === "send" ? [unsent, ...tab.state.queued] : [unsent];
    // In the background the text parks in the tab's own draft, so it is not lost.
    if (live) this.deps.composer().setComposerValueQuiet(takeBackQueued(tab.state, this.deps.inputEl().value, messages));
    else tab.state.draft = takeBackQueued(tab.state, tab.state.draft, messages);
    if (!live) return;
    this.deps.renderChips();
    if (kind === "send" && !cancelled && tab.service.getActiveProfile().lost) this.deps.pickProfile();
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
      await retryLastTurn(this.deps, () => this.prep.isActive(state), messageId);
    } finally {
      this.retrying.delete(state);
    }
  }

  async captureInlineInstruction(instruction: string): Promise<void> {
    const tab = this.deps.activeTab();
    const service = tab.service;
    // As a normal send does: a tab that still opens gets its session first, else the token is stale before the turn starts.
    await service.initialize();
    const expectedToken = service.getSessionToken();
    const live = this.deps.isLiveTab(tab);
    if (live) this.deps.clearEmptyState();
    const release = live ? this.deps.renderOutgoingUserMessage(`# ${instruction}`, []) : undefined;
    try {
      await service.invokeInstruction(instruction, expectedToken);
    } finally {
      release?.();
    }
    if (this.deps.isLiveTab(tab)) this.deps.showServiceError();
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
        if (event.message.role === "user") transcript.endUserMessage(event.message, messageBranchIndex(this.deps.service(), event.message));
        if (event.message.role === "toolResult") transcript.reconcileToolResult(event.message, this.deps.service().approvalRecords().get((event.message as { toolCallId?: string }).toolCallId ?? ""));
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

