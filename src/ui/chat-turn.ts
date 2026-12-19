import type { AgentEvent, AgentMessage } from "@earendil-works/pi-agent-core";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { App } from "obsidian";
import type { AgentService } from "../agent/agent-service";
import type { ChatTab } from "./chat-tabs";
import type { ChatTabWorkingState, StagedPromptContext } from "./chat-tab-state";
import { stagePromptContext } from "./chat-tab-state";
import { parseInlineInstruction, resolveComposerAction, restoreUndeliveredText, stripContextPreamble, type ComposerSubmitSource } from "./composer-input";
import { assemblePrompt, sentUserText } from "../agent/prompt-context";
import { buildPromptContext, loadImageAttachments as loadContextImageAttachments } from "./context-builder";
import type { ContextAttachment } from "./context-attachments";
import { errorMessage } from "../utils/errors";
import { failedLastTurnIndex, isRetryTarget, lastUserTurn, toolResultText } from "../agent/message-content";
import { safeJson } from "./format";
import type { TranscriptView } from "./transcript-view";
import { autoGrow } from "./chat-layout";
import { unsentImageChips } from "./unsent-image-chips";

export interface ChatTurnComposerPort {
  queueComposerPrompt(): void;
  pushHistory(text: string): void;
  clearQueuedPrompt(): void;
  endEditing(restoreDraft: boolean): void;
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
    if (!text) return;

    // One decision for Enter, the toolbar button, the queue action, and steering.
    // The toolbar button queues while a turn is still preparing, matching its chrome state.
    switch (resolveComposerAction(source, service.isStreaming() || (source === "button" && service.isTurnInFlight()))) {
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
    composer.endEditing(false);

    composer.pushHistory(text);
    await this.deliver(text, editIndex, editAttachments);
  }

  /**
   * The one place that decides what composer text is: a standing instruction, a
   * slash command, or a prompt. A typed send and a queued send both end here.
   */
  private async deliver(text: string, editIndex: number | null, editAttachments?: ContextAttachment[]): Promise<void> {
    const input = this.deps.inputEl();
    input.value = "";
    autoGrow(input);
    // An edit rewrites a sent turn: its text is a prompt, even when it starts with "/" or "#".
    if (editIndex !== null) { await this.editAndResend(editIndex, text, this.deps.activeTab(), editAttachments); return; }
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

  /** Rewind to `index`, drop that turn and everything after, then send the edit. */
  async editAndResend(index: number, text: string, boundTab?: ChatTab, editAttachments?: ContextAttachment[]): Promise<void> {
    const tab = boundTab ?? this.deps.activeTab(), service = tab.service;
    // A send that cannot start (no key, spend cap) must leave the conversation as it is:
    // the rewind below is the one step that cannot be undone.
    let blocked: string | undefined;
    try {
      blocked = service.promptBlockReason();
    } catch (error) {
      // No live agent to ask (a swap is under way): refuse like a blocked send, keep the text.
      blocked = errorMessage(error);
    }
    if (blocked) {
      this.deps.renderErrorMessage(blocked);
      this.restoreUnsentText(this.deps.activeTab(), text);
      return;
    }
    // Hold the guard over the rewind: a second submit during it must not reach the service first.
    // The send below takes the guard over; this only clears it if the send never started.
    const prep = this.prepOf(this.deps.state());
    const hold = Symbol("edit");
    prep.owner = hold;
    try {
      try {
        const nextToken = await service.truncateMessages(index);
        // A tab switch or session change during the rewind must not send the edit into another conversation (A01-M6c).
        if (this.deps.activeTab() !== tab || service.getSessionToken() !== nextToken) {
          service.reportSessionChanged(); this.deps.showServiceError(); this.restoreUnsentText(tab, text); return;
        }
        if (this.deps.isLiveTab(tab)) this.deps.renderTranscript(service.getMessages());
      } catch (error) {
        // A failed session rewrite or re-render must not silently swallow the edit.
        this.deps.renderErrorMessage(errorMessage(error));
        this.restoreUnsentText(tab, text);
        return;
      }
      // Chips staged for the next message are not part of the rewritten turn: they stay staged.
      await this.dispatchPrompt(text, "send", { withChips: false, tab, attachments: editAttachments });
    } finally {
      if (prep.owner === hold) prep.owner = null;
    }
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
      sentText: service.isAutoCompactionDue?.() ? undefined : sentUserText(service.getMessages(), service.queuedUserTexts()),
    });
    if (!stillBound()) return null;
    const prompt = assemblePrompt(context, text);
    // Image attachments ride as multimodal content parts, not text context.
    // One reading of the model's support decides both what is loaded and what the user is told.
    const supportsImages = service.supportsImages();
    const images = await loadContextImageAttachments({ app, attachments: staged.attachments, supportsImages });
    if (!stillBound()) return null;
    return { prompt, images, sessionToken, unsent: supportsImages ? [] : unsentImageChips(app, staged.attachments) };
  }

  async sendPrompt(text: string): Promise<void> {
    await this.dispatchPrompt(text, "send");
  }

  async steerActiveTurn(text: string): Promise<void> {
    await this.dispatchPrompt(text, "steer");
  }

  /**
   * One pipeline for a new turn ("send") and for text queued into the running
   * turn ("steer"): stage context from the active tab, build the prompt (the
   * dedupe reads the session's own messages), and hand it to the service.
   */
  private async dispatchPrompt(text: string, kind: "send" | "steer", options: { withChips?: boolean; tab?: ChatTab; attachments?: ContextAttachment[] } = {}): Promise<void> {
    const tab = options.tab ?? this.deps.activeTab();
    const service = tab.service;
    const staged = stagePromptContext(tab.state, this.deps.effectiveActiveNote());
    if (options.attachments !== undefined) staged.attachments = [...options.attachments]; else if (options.withChips === false) staged.attachments = [];
    this.deps.clearEmptyState();
    let accepted = false;
    const prep = this.prepOf(tab.state);
    const stopsBefore = prep.stops;
    const owner = kind === "send" ? Symbol("send") : null;
    if (owner) prep.owner = owner;
    try {
      const prepared = await this.preparePromptSend(tab, staged, text);
      if (!prepared) return;
      // A Stop pressed while this was preparing cancels it: the text goes back to the composer.
      if (prep.stops !== stopsBefore) return;
      // Chips are send-only: they leave the composer once the model run takes them.
      const sent = (waitingReports = 0): void => {
        // From here the service's own in-flight flag guards the next send.
        if (owner && prep.owner === owner) prep.owner = null;
        // The bubble renders only on acceptance (#579): a blocked send (no key, spend cap,
        // session changed) must leave no bubble and no pending slot in the transcript counter.
        // Only what the user attached shows in the bubble; the active-note pointer is not an attachment.
        // Render before marking acceptance: a render failure leaves the send unaccepted, so the
        // text restores in the finally below instead of vanishing with a turn that never ran.
        if (kind === "send" && this.deps.isLiveTab(tab)) this.deps.renderOutgoingUserMessage(text, staged.attachments, prepared.images, service.getMessages().length + waitingReports);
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
        await service.sendPrompt(prepared.prompt, prepared.images, prepared.sessionToken, sent);
      } else {
        this.deps.statusEl().setText("Queued for the active turn.");
        await service.steerPrompt(prepared.prompt, prepared.images, prepared.sessionToken, sent);
      }
      if (!this.deps.isLiveTab(tab)) return;
    } catch (error) {
      if (!this.deps.isLiveTab(tab)) return;
      // A failure while preparing (storage, vault read) is shown, not left as a silent rejection.
      this.deps.renderErrorMessage(errorMessage(error));
      return;
    } finally {
      if (owner && prep.owner === owner) prep.owner = null;
      if (!accepted) this.restoreUnsentText(tab, text);
    }
    this.deps.showServiceError();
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
  // eslint-disable-next-line sonarjs/cognitive-complexity -- retry guard, rewind and continue stay one prompt transaction.
  async retryLast(messageId?: number): Promise<void> {
    const tab = this.deps.activeTab();
    const service = tab.service;
    const state = this.deps.state();
    // A send that is still preparing goes first: Ask again must not run ahead of it.
    if (service.isStreaming() || service.isTurnInFlight?.() || this.prepOf(state).owner !== null) {
      if (service.isStreaming() || service.isTurnInFlight?.()) this.deps.statusEl().setText("Wait for the current turn to finish before asking again.");
      return;
    }
    // Bind the retry to the session that is active now: the transcript rewrite
    // below can await, and a same-tab session load during that await must not
    // receive this prompt.
    let sessionToken = service.getSessionToken();
    const messages = service.getMessages();
    const failedIndex = failedLastTurnIndex(messages);
    if (messageId !== undefined && !isRetryTarget(messages, messageId, failedIndex)) return;
    const lastTurn = lastUserTurn(messages);
    const prompt = state.lastSentPrompt ?? lastTurn?.text;
    if (!prompt) return;
    // Pair images with the text they were sent with: a stale lastSentPrompt
    // from a blocked send must not pick up an older turn's images.
    const images = lastTurn?.text === prompt ? lastTurn.images : [];
    const display = state.lastSentDisplay ?? stripContextPreamble(prompt);
    // A failed turn is replaced, not repeated: drop only the trailing failed
    // assistant reply (if any) and continue from the kept user message and tool
    // results, so the model sees the prompt once. Only when it is the turn
    // being retried. `messages.length` means a stopped tool batch with no reply
    // to drop: keep everything and continue from the tool results.
    if (failedIndex !== undefined && lastTurn?.text === prompt) {
      this.deps.clearEmptyState();
      if (failedIndex < messages.length) {
        try {
          // The rewind starts a new conversation token; bind the continuation to it.
          sessionToken = await service.truncateMessages(failedIndex);
        } catch (error) {
          this.deps.renderErrorMessage(errorMessage(error));
          return;
        }
        if (service.getSessionToken() !== sessionToken) {
          service.reportSessionChanged();
          this.deps.showServiceError();
          return;
        }
        if (this.deps.isLiveTab(tab)) {
          this.deps.renderTranscript(service.getMessages());
        }
      }
      await service.continueTurn(sessionToken);
      if (!this.deps.isLiveTab(tab)) return;
      this.deps.showServiceError();
      return;
    }
    this.deps.clearEmptyState();
    // A retried image turn shows the same thumbnails it sends (#250). The bubble renders only
    // on acceptance, like a blocked send (#579): a refused retry leaves no bubble or counter slot.
    // The repin still follows the retry attempt, as the scroll did when the bubble rendered here.
    this.deps.scrollToBottom({ force: true });
    await service.sendPrompt(prompt, images, sessionToken, (waitingReports = 0) => {
      if (this.deps.isLiveTab(tab)) this.deps.renderOutgoingUserMessage(display, [], images, service.getMessages().length + waitingReports);
    });
    if (!this.deps.isLiveTab(tab)) return;
    this.deps.showServiceError();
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
      case "message_end":
        if (event.message.role === "user") transcript.endUserMessage(event.message);
        if (event.message.role === "assistant") transcript.finalizeBubble(event.message);
        break;
      case "tool_execution_start":
        transcript.startStep(event.toolCallId, event.toolName, safeJson(event.args));
        break;
      case "tool_execution_update":
        transcript.ensureBubble().updateStep(event.toolCallId, event.partialResult);
        break;
      case "tool_execution_end": {
        // A rule blocked the call with no card: its row says so, as replay will.
        const blocked = this.deps.service().approvalRecords().get(event.toolCallId);
        if (blocked === "blocked") transcript.recordApprovalOutcome(event.toolCallId, blocked);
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

