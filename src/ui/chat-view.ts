import { onCapabilitiesChanged } from "../llm/capability-store";
import type { SubagentTranscriptEntry } from "../tools/subagent-tool";
import { ItemView, Platform, Scope, TFile, TFolder, type ViewStateResult, type WorkspaceLeaf, setIcon } from "obsidian";
import { SubagentReportModal } from "./report-modal";
import { trackKeyboardOverlap } from "./keyboard-overlap";
import type { AgentEvent, AgentMessage } from "@earendil-works/pi-agent-core";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { AgenticChatHost } from "../plugin-host";
import type { AgentService } from "../agent/agent-service";
import type { AskUserRequest } from "../tools/ask-user-tool";
import type { ToolApprovalRequest, UserApprovalChoice } from "../agent/tool-call-controller";
import { ApprovalCard } from "./approval-card";
import { VIEW_TYPE_AGENT_CHAT } from "../constants";
import { errorMessage } from "../utils/errors";
import { Notifier, showErrorNotice, showNotice } from "./notifications";
import { type AcItem, FOLDER_PREFIX } from "./autocomplete";
import { AutocompleteMenu } from "./autocomplete-menu";
import type { ComposerSubmitSource } from "./composer-input";
import { resetChatTabState, sentHistoryFromMessages, type ChatTabWorkingState } from "./chat-tab-state";
import { ChatTabs, type ChatTab } from "./chat-tabs";
import { SavedTabs } from "./view-tab-state";
import type { TabHeaderElements } from "./tab-strip";
import { ChatComposer } from "./composer-controller";
import { ChatChrome } from "./chat-chrome";
import { ChatTurn } from "./chat-turn";
import { ChatActions } from "./chat-actions";
import { buildLayout as buildChatLayout } from "./chat-layout";
import {
  createTextContextAttachment,
  type LineRange,
  type ContextAttachment,
} from "./context-attachments";
import {
  type AgentMode,
  MODES,
  resolveModeTransition,
  validateModeTransition,
} from "../agent/modes";
import { SessionActivationCoordinator, type SessionUiResetOptions } from "./session-activation-coordinator";
import {
  renderActionPanel,
  renderDoctorPanel,
  renderErrorPanel,
  renderInfoPanel,
} from "./info-panel-renderer";
import type { ActionRow } from "./workflow-renderer";
import { TranscriptView } from "./transcript-view";
import type { SlashContext } from "./slash/context";
import { persistEffortLevel } from "./slash/model";
import { acHook } from "./test-hooks";
import { deletePreviousWord } from "./composer-keys";
import { confirmWithOption } from "./confirm-modal";

/** What a click must leave alone: controls, links, fields, and the approval card. */
const INTERACTIVE_SELECTOR =
  'a, button, input, textarea, select, summary, label, [role="button"], [role="link"], [role="menuitem"], [role="tab"], [contenteditable="true"], .agentic-chat-approval, .agentic-chat-ask-user';

export { VIEW_TYPE_AGENT_CHAT };

/** Status line text while an approval card waits in the active tab. */
const APPROVAL_STATUS = "Waiting for your approval";

export class ChatView extends ItemView {
  private chatTabsOwner?: ChatTabs;
  private composerOwner?: ChatComposer;
  private chromeOwner?: ChatChrome;
  private turnOwner?: ChatTurn;
  private actionsOwner?: ChatActions;
  private tabHeader?: TabHeaderElements;
  // The active note's path: it follows the focused leaf; each tab decides whether it is suppressed.
  private activeNotePath: string | null = null;

  private messagesEl!: HTMLElement;
  private transcript!: TranscriptView;
  private emptyStateEl: HTMLElement | null = null;
  private chipsEl!: HTMLElement;
  private fieldEl!: HTMLElement;
  private inputEl!: HTMLTextAreaElement;
  private modeToggleEl!: HTMLElement;
  private modeIconEl?: HTMLElement;
  private modeLabelEl?: HTMLElement;
  private menu!: AutocompleteMenu;
  private sendButton!: HTMLButtonElement;
  private stopButton!: HTMLButtonElement;
  private statusEl!: HTMLElement;
  private editCancelEl!: HTMLButtonElement;
  private modelPillEl!: HTMLElement;
  private effortKnobEl!: HTMLElement;
  private contextEl!: HTMLElement;
  private contextRingEl!: SVGCircleElement;
  private contextPercentEl!: HTMLElement;
  private sessionCostEl!: HTMLElement;
  /** A pointer press in this view is being handled; its click decides focus. */
  private pointerActivation = false;
  private closed = true;

  constructor(
    leaf: WorkspaceLeaf,
    private readonly plugin: AgenticChatHost,
  ) {
    super(leaf);
  }

  /**
   * Obsidian binds Ctrl+W to "close tab" before the textarea sees the key.
   * While the composer has focus, Ctrl+W deletes the previous word, as in a
   * terminal (U3 #7). The scope exists only while the composer is focused, so
   * Ctrl+W anywhere else still closes the tab; on macOS Cmd+W is untouched.
   */
  private wireComposerKeyScope(input: HTMLTextAreaElement): void {
    if (Platform.isMacOS) return;
    const scope = new Scope(this.app.scope);
    scope.register(["Ctrl"], "w", (event) => {
      // Mid-composition (IME) the key belongs to the IME: neither delete nor close.
      if (!event.isComposing) deletePreviousWord(input);
      return false;
    });
    let pushed = false;
    const pop = () => {
      if (!pushed) return;
      pushed = false;
      this.app.keymap?.popScope(scope);
    };
    this.registerDomEvent(input, "focus", () => {
      if (pushed) return;
      if (!this.app.keymap) return;
      pushed = true;
      this.app.keymap.pushScope(scope);
    });
    this.registerDomEvent(input, "blur", pop);
    // A popout window that loses OS focus keeps its DOM focus (no blur), and
    // the keymap is one stack for all windows: pop on window blur too. The
    // composer's focus event fires again when its window comes back.
    const win = input.ownerDocument.defaultView;
    if (win) this.registerDomEvent(win, "blur", pop);
    this.register(pop);
  }

  getViewType(): string {
    return VIEW_TYPE_AGENT_CHAT;
  }

  getDisplayText(): string {
    return "Agentic chat";
  }

  getIcon(): string {
    return "messages-square";
  }

  private savedTabsOwner: SavedTabs | undefined;

  private get savedTabs(): SavedTabs {
    return (this.savedTabsOwner ??= new SavedTabs({
      tabs: () => this.chatTabs,
      restore: (state) => this.actions.restoreTabs(state),
      save: () => {
        if (!this.closed) this.app.workspace.requestSaveLayout();
      },
    }));
  }

  override getState(): Record<string, unknown> {
    return { ...super.getState(), ...this.savedTabs.state() };
  }

  override async setState(state: unknown, result: ViewStateResult): Promise<void> {
    await super.setState(state, result);
    await this.savedTabs.load(state);
  }

  private get chatTabs(): ChatTabs {
    return (this.chatTabsOwner ??= new ChatTabs({
      createService: (handlers) => this.plugin.createAgentService(handlers),
      askUser: (tab, request, signal) => this.askUserForTab(tab, request, signal),
      confirmToolCall: (tab, request, signal) => this.confirmToolCallForTab(tab, request, signal),
      onActiveEvent: (event) => this.handleAgentEvent(event),
      onActiveSubagentUpdate: (toolCallId, details) => this.transcript.updateSubagent(toolCallId, details),
      onBackgroundFinished: (tabNumber) => {
        this.notifier.notify("agentFinished", `Tab ${tabNumber} finished responding.`);
      },
      isViewClosed: () => this.closed,
      header: () => this.tabHeader,
      onTabsChanged: () => this.savedTabs.changed(),
      openHistory: () => void this.actions.createSessionWorkflow().run(""),
      composerValue: () => this.inputEl.value,
      setComposerValueQuiet: (value) => this.setComposerValueQuiet(value),
      setStatus: (text) => this.statusEl.setText(text),
      prepareSwitch: () => {
        this.cancelAutocomplete();
        this.menu.hide();
        this.endEditing(false);
      },
      endEditing: () => this.endEditing(false),
      renderChips: () => this.renderChips(),
      syncChrome: () => this.syncChrome(),
      flushQueuedPromptIfReady: () => this.flushQueuedPromptIfReady(),
      renderActiveTab: () => this.renderActiveTab(),
      initializeFreshTab: (tab) => this.initializeFreshTab(tab),
      startNewConversation: () => this.startNewConversation(),
    }));
  }

  private get composer(): ChatComposer {
    return (this.composerOwner ??= new ChatComposer({
      app: this.app,
      service: () => this.service,
      state: () => this.state,
      inputEl: () => this.inputEl,
      menu: () => this.menu,
      chipsEl: () => this.chipsEl,
      statusEl: () => this.statusEl, isPreparing: () => this.turn.isPreparing(),
      editCancelEl: () => this.editCancelEl,
      activeNotePath: () => this.activeNotePath,
      setActiveNotePath: (path) => {
        this.activeNotePath = path;
      },
      renderChips: () => this.renderChips(),
      syncChrome: () => this.syncChrome(),
    }));
  }

  private get chrome(): ChatChrome {
    return (this.chromeOwner ??= new ChatChrome({
      app: this.app,
      plugin: this.plugin,
      service: () => this.service,
      state: () => this.state,
      transcript: () => this.transcript,
      elements: {
        effortKnobEl: () => this.effortKnobEl,
        modelPillEl: () => this.modelPillEl,
        contextEl: () => this.contextEl,
        contextRingEl: () => this.contextRingEl,
        contextPercentEl: () => this.contextPercentEl,
        sessionCostEl: () => this.sessionCostEl,
        sendButton: () => this.sendButton,
        composerInput: () => this.inputEl,
        stopButton: () => this.stopButton,
        statusEl: () => this.statusEl,
      },
      isAnyTabStreaming: () => this.chatTabs.isAnyTabStreaming(),
      isViewFocused: () => this.app.workspace.getActiveViewOfType(ChatView) === this,
      syncControls: () => this.syncControls(),
    }, new Notifier(() => this.plugin.settings.notifications.enabled)));
  }

  private get turn(): ChatTurn {
    return (this.turnOwner ??= new ChatTurn({
      app: this.app,
      service: () => this.service,
      activeTab: () => this.activeTab,
      state: () => this.state,
      isLiveTab: (tab) => this.isLiveTab(tab),
      inputEl: () => this.inputEl,
      statusEl: () => this.statusEl,
      transcript: () => this.transcript,
      chrome: () => this.chrome,
      composer: () => this.composer,
      clearEmptyState: () => this.clearEmptyState(),
      effectiveActiveNote: () => this.effectiveActiveNote(),
      handleSlashCommand: (raw) => this.actions.handleSlashCommand(raw),
      sendPrompt: (text) => this.sendPrompt(text),
      renderErrorMessage: (message) => this.renderErrorMessage(message),
      renderOutgoingUserMessage: (text, attachments, images, editIndex) =>
        editIndex === undefined ? this.renderOutgoingUserMessage(text, attachments, images) : this.renderOutgoingUserMessage(text, attachments, images, true, editIndex),
      renderTranscript: (messages) => this.renderTranscript(messages),
      showServiceError: () => this.showServiceError(),
      scrollToBottom: (options) => this.scrollToBottom(options),
      renderChips: () => this.renderChips(),
      syncChrome: () => this.syncChrome(),
    }));
  }

  private get actions(): ChatActions {
    return (this.actionsOwner ??= new ChatActions({
      slashCtx: () => this.slashCtx,
      service: () => this.service,
      tabs: () => this.chatTabs,
      switchToTab: (index) => this.switchToTab(index),
      loadConversation: (load) => this.createSessionActivationCoordinator().loadConversation(load),
      clearQueuedPrompt: () => this.composer.clearQueuedPrompt(),
      clearEmptyState: () => this.clearEmptyState(),
      renderErrorMessage: (message) => this.renderErrorMessage(message),
      renderInfoMessage: (title, entries) => this.renderInfoMessage(title, entries),
    }));
  }

  private get notifier(): Notifier {
    return this.chrome.notifier;
  }

  private addAttachment(entry: ContextAttachment): void {
    this.composer.addAttachment(entry);
  }

  private pushAttachment(entry: ContextAttachment): boolean {
    return this.composer.pushAttachment(entry);
  }

  private renderChips(): void {
    this.composer.renderChips();
  }

  private syncActiveNote(): void {
    this.composer.syncActiveNote();
  }

  private effectiveActiveNote(): string | null {
    return this.composer.effectiveActiveNote();
  }

  private beginEdit(index: number, displayText: string, el: HTMLElement): void {
    this.composer.beginEdit(index, displayText, el);
  }

  private cancelEditing(): void {
    this.composer.cancelEditing();
  }

  private endEditing(restoreDraft: boolean): void {
    this.composer.endEditing(restoreDraft);
  }

  private setComposerValue(value: string): void {
    this.composer.setComposerValue(value);
  }

  private setComposerValueQuiet(value: string): void {
    this.composer.setComposerValueQuiet(value);
  }

  private pushHistory(text: string): void {
    this.composer.pushHistory(text);
  }

  private resetHistoryNav(): void {
    this.composer.resetHistoryNav();
  }

  private recallHistory(direction: -1 | 1): boolean {
    return this.composer.recallHistory(direction);
  }

  private scheduleAutocomplete(): void {
    this.composer.scheduleAutocomplete();
  }

  private cancelAutocomplete(): void {
    this.composer.cancelAutocomplete();
  }

  private chooseAutocomplete(item: AcItem, run: boolean): void {
    // Submit like a typed Enter, so a running turn routes it the same way.
    if (this.composer.chooseAutocomplete(item) && run) void this.submit("enter");
  }

  private handleDrop(event: DragEvent): void {
    this.composer.handleDrop(event);
  }

  private queueComposerPrompt(): void {
    this.composer.queueComposerPrompt();
  }

  private clearQueuedPrompt(): void {
    this.composer.clearQueuedPrompt();
  }

  private get tabs(): ChatTab[] {
    return this.chatTabs.allTabs();
  }

  private set tabs(value: ChatTab[]) {
    this.chatTabs.setTabs(value);
  }

  private get activeTabIndex(): number {
    return this.chatTabs.activeIndexValue;
  }

  private set activeTabIndex(value: number) {
    this.chatTabs.setActiveIndex(value);
  }

  /** The active tab's agent service. Tabs are created before any service access. */
  private get service(): AgentService {
    return this.chatTabs.service;
  }

  private get activeTab(): ChatTab {
    return this.chatTabs.activeTab;
  }

  /** The active tab's working state: attachments, caches, queue, notifications, last send. */
  private get state(): ChatTabWorkingState {
    return this.activeTab.state;
  }

  private isLiveTab(tab: ChatTab): boolean {
    return this.chatTabs.isLiveTab(tab);
  }

  private switchToTab(index: number): Promise<void> {
    return this.chatTabs.switchToTab(index);
  }

  private tabLabel(tab: ChatTab): string {
    return this.chatTabs.tabLabel(tab);
  }

  private syncTabStrip(): void {
    this.chatTabs.syncTabStrip();
  }

  private async initializeFreshTab(tab: ChatTab): Promise<void> {
    await this.createSessionActivationCoordinator().initializeFreshTab(
      // A new tab is always a fresh session, never a continuation of tab 0's.
      () => tab.service.newSession(),
      (error) => showErrorNotice(`Agentic chat: ${errorMessage(error)}`),
    );
  }

  async onOpen(): Promise<void> {
    this.closed = false;
    this.buildLayout();
    trackKeyboardOverlap(this, this.contentEl);
    // First tab continues the most-recent session (initialize); later tabs each
    // start a fresh session. Each tab's service has its own event subscription.
    this.chatTabs.setTabs([this.chatTabs.createTab()]);
    // The mention list is cached; drop it whenever the vault's file set changes.
    const invalidate = () => {
      this.composer.invalidateMentionCache();
    };
    this.registerEvent(this.app.vault.on("create", invalidate));
    this.registerEvent(this.app.vault.on("delete", invalidate));
    this.registerEvent(this.app.vault.on("rename", invalidate));
    // A gateway probe can change the effort levels the knob offers.
    this.register(onCapabilitiesChanged(() => this.syncChrome()));
    this.registerEvent(this.app.vault.on("modify", invalidate));
    // Keep the active-note pointer target in sync as the focused leaf/file changes.
    this.registerEvent(
      this.app.workspace.on("active-leaf-change", (leaf) => {
        this.syncActiveNote();
        this.focusComposerOnReturn(leaf);
      }),
    );
    this.registerDomEvent(this.contentEl, "pointerdown", () => {
      this.pointerActivation = true;
    });
    // A drag that ends without a click must not leave the flag set: clear it
    // after the click (if any) had its turn.
    // On the document, so a press released outside the view clears it too.
    this.registerDomEvent(this.contentEl.ownerDocument, "pointerup", () => {
      window.setTimeout(() => (this.pointerActivation = false), 0);
    });
    this.registerDomEvent(this.contentEl, "pointercancel", () => {
      this.pointerActivation = false;
    });
    this.registerDomEvent(this.contentEl, "click", (event) => this.focusComposerOnChromeClick(event));
    this.registerEvent(this.app.workspace.on("file-open", () => this.syncActiveNote()));
    await this.createSessionActivationCoordinator().initializeActiveSession(
      () => this.service.initialize(),
      (error) => showErrorNotice(`Agentic chat: ${errorMessage(error)}`),
    );
  }

  /**
   * Back to this pane by keyboard or command (Ctrl+Tab, a hotkey): the
   * composer takes focus. A pointer activation is left to the click handler,
   * which knows what was clicked (U3 #6).
   */
  private focusComposerOnReturn(leaf: WorkspaceLeaf | null): void {
    if (leaf !== this.leaf || this.closed || Platform.isMobile) return;
    if (this.pointerActivation) return;
    // Obsidian focuses the leaf itself right after this event; focus after it.
    window.setTimeout(() => {
      if (this.app.workspace.getActiveViewOfType(ChatView) === this) this.focusComposerIfFree();
    }, 0);
  }

  /** A click on plain chat chrome (not a control, not a text selection) focuses the composer. */
  private focusComposerOnChromeClick(event: MouseEvent): void {
    this.pointerActivation = false;
    if (this.closed || Platform.isMobile || event.defaultPrevented || event.button !== 0) return;
    const node = event.target as Node | null;
    const target = node?.instanceOf(Element) ? node : null;
    if (!target || target.closest(INTERACTIVE_SELECTOR)) return;
    const selection = this.contentEl.ownerDocument.getSelection();
    if (selection && !selection.isCollapsed) return;
    this.focusComposerIfFree();
  }

  private focusComposerIfFree(): void {
    // A waiting approval owns Enter and Esc; never pull focus away from it.
    if ((this.activeTab?.pendingApprovals ?? []).some((card) => !card.settled)) return;
    const active = this.contentEl.ownerDocument.activeElement;
    if (active && active !== this.inputEl && this.contentEl.contains(active) && active.matches(INTERACTIVE_SELECTOR)) return;
    this.inputEl?.focus();
  }

  async onClose(): Promise<void> {
    this.closed = true;
    this.cancelAutocomplete();
    this.menu?.detach();
    this.transcript?.dispose();
    // The view owns its tab services; dispose them so no detached agent keeps
    // running. Each dispose stops a running turn first, so its end is saved.
    const tabs = this.tabs;
    this.tabs = [];
    this.chatTabs.clear();
    await Promise.all(
      tabs.map((tab) => {
        tab.unsubscribe();
        for (const card of tab.pendingApprovals ?? []) card.stop();
        return tab.service.dispose();
      }),
    );
  }

  /** Add a vault file/folder from an Obsidian context menu to the next prompt. */
  attachVaultEntryFromMenu(entry: TFile | TFolder): void {
    const attachment = entry instanceof TFolder ? `${FOLDER_PREFIX}${entry.path}` : entry.path;
    this.addAttachment(attachment);
    this.inputEl.focus();
  }

  /** Add selected editor text from an Obsidian context menu to the next prompt. */
  attachSelectionFromMenu(text: string, sourcePath?: string, lines?: LineRange): void {
    const selected = text.trim();
    if (!selected) return;
    if (sourcePath && this.service.isPathIgnored(sourcePath)) {
      showErrorNotice("That selection is in an ignored note, so Agentic Chat will not attach it.");
      return;
    }
    const attachment = createTextContextAttachment({ text: selected, sourcePath, lines });
    this.pushAttachment(attachment);
    this.inputEl.focus();
  }

  /** Re-render the transcript + chrome for the active tab (after a switch/close). */
  private renderActiveTab(): void {
    this.createSessionActivationCoordinator().renderActiveTab();
    // Cards that settled while this tab was in the background: show them once.
    for (const card of this.activeTab.unseenApprovals ?? []) this.transcript.mountApproval(card);
    this.activeTab.unseenApprovals = [];
    // Pending approvals wait in their tab's transcript: put every card back.
    const pending = (this.activeTab.pendingApprovals ?? []).filter((card) => !card.settled);
    for (const card of pending) this.transcript.mountApproval(card);
    if (pending.length > 0) {
      this.statusEl.setText(APPROVAL_STATUS);
      pending[0].focus(this.inputEl.value.trim().length > 0);
    }
    // Chips depend on the newly active tab's state; the
    // coordinator only syncs chrome, so re-render them here or a queued-prompt
    // chip (and context chips) would stay stale/invisible after a tab switch.
    this.renderChips();
  }

  private async askUserForTab(tab: ChatTab, request: AskUserRequest, signal?: AbortSignal): Promise<string> {
    const index = this.tabs.indexOf(tab);
    if (index === -1) throw new Error("The chat tab that asked the question is no longer open.");
    if (tab !== this.activeTab) await this.switchToTab(index);
    return await this.renderAskUserPrompt(request, signal);
  }

  /**
   * An inline approval card in the tab's transcript, below the turn's activity
   * line. A background tab gets the orange dot and a notice; its card waits in
   * that tab and shows when the user switches to it (no auto-switch).
   */
  private async confirmToolCallForTab(
    tab: ChatTab,
    request: ToolApprovalRequest,
    signal?: AbortSignal,
  ): Promise<UserApprovalChoice> {
    const index = this.tabs.indexOf(tab);
    if (index === -1) throw new Error("The chat tab that requested approval is no longer open.");
    const card = new ApprovalCard({ app: this.app, request, signal });
    tab.pendingApprovals = [...(tab.pendingApprovals ?? []), card];
    this.syncTabStrip();
    if (tab === this.activeTab) {
      this.transcript.mountApproval(card);
      this.statusEl.setText(APPROVAL_STATUS);
      card.focus(this.inputEl.value.trim().length > 0);
    } else {
      this.notifier.notify("approval", `Tab ${index + 1} • ${this.tabLabel(tab)} needs approval: ${request.label}`);
    }
    try {
      // "Allow in this chat" stays in the tab's tool gate; settings keep their own rules (A5).
      return await card.choice;
    } finally {
      tab.pendingApprovals = (tab.pendingApprovals ?? []).filter((pending) => pending !== card);
      // Settled out of sight: keep it for the switch-back (recorded once).
      if (tab !== this.activeTab && this.tabs.includes(tab)) tab.unseenApprovals = [...(tab.unseenApprovals ?? []), card];
      // In sight: the card leaves; its step row says "Allowed by you" (U4 #4).
      else if (tab === this.activeTab && !this.closed) this.transcript.recordApproval(card);
      // A settled card gives up focus; when nothing else holds it, hand it on.
      const active = this.containerEl.ownerDocument.activeElement;
      // Only when this chat is still the active view: a click in another
      // pane leaves focus on <body> too, and must not pull keys back here.
      const lost =
        (!active || active === this.containerEl.ownerDocument.body || !active.isConnected) &&
        this.app.workspace.getActiveViewOfType(ChatView) === this;
      // Another card in this tab may still wait: keep the needs-you state until the last one settles.
      if (tab.pendingApprovals.length === 0 && tab === this.activeTab && !this.closed) {
        this.transcript.approvalSettled();
        if (this.statusEl.textContent === APPROVAL_STATUS) this.statusEl.setText("");
        // The last card is done: back to the composer, the natural next step.
        // On a phone that focus opens the keyboard over the transcript (A02-M24).
        if (lost && !Platform.isMobile) this.inputEl.focus();
      } else if (tab === this.activeTab && !this.closed) {
        // Hand focus on to the next waiting card, so Enter and Esc keep working.
        // `focus` itself leaves the composer and another card's focus alone.
        const next = tab.pendingApprovals.find((pending) => !pending.settled);
        if (next && lost) next.focus(this.inputEl.value.trim().length > 0);
      }
      this.syncTabStrip();
    }
  }

  private async renderAskUserPrompt(request: AskUserRequest, signal?: AbortSignal): Promise<string> {
    this.clearEmptyState();
    const el = acHook(this.messagesEl.createDiv({ cls: ["agentic-chat-message", "agentic-chat-info", "agentic-chat-ask-user"] }), "ask-user");
    const details = el.createEl("details", { cls: "agentic-chat-info-details" });
    details.open = true;
    details.createEl("summary", { text: "Question from agent" });
    const body = details.createDiv({ cls: "agentic-chat-info-body" });
    body.createDiv({ cls: "agentic-chat-ask-question", text: request.question });
    const answerState = body.createDiv({ cls: "agentic-chat-ask-state", text: "Waiting for your answer." });
    const controls = body.createDiv({ cls: "agentic-chat-ask-controls" });
    const choices = request.choices.length ? controls.createDiv({ cls: "agentic-chat-ask-choices" }) : null;
    const textarea = acHook(controls.createEl("textarea", {
      cls: "agentic-chat-ask-input",
      attr: { rows: "3", placeholder: "Type an answer..." },
    }), "ask-input");
    const submit = acHook(controls.createEl("button", { cls: ["mod-cta", "agentic-chat-ask-submit"], text: "Send answer" }), "ask-submit");

    this.scrollToBottom({ force: true });
    textarea.focus();

    return await new Promise<string>((resolve, reject) => {
      let settled = false;
      const cleanup = () => signal?.removeEventListener("abort", onAbort);
      const settle = (answer: string) => {
        const trimmed = answer.trim();
        if (!trimmed || settled) {
          textarea.focus();
          return;
        }
        settled = true;
        cleanup();
        textarea.disabled = true;
        submit.disabled = true;
        controls.addClass("is-answered");
        answerState.setText(`Answered: ${trimmed}`);
        el.detach();
        this.scrollToBottom({ force: true });
        resolve(trimmed);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        textarea.disabled = true;
        submit.disabled = true;
        controls.addClass("is-cancelled");
        answerState.setText("Question cancelled.");
        reject(new Error("ask_user was cancelled."));
      };

      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      for (const choice of request.choices) {
        choices?.createEl("button", { cls: "agentic-chat-ask-choice", text: choice }).addEventListener("click", () => settle(choice));
      }
      submit.addEventListener("click", () => settle(textarea.value));
      textarea.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          settle(textarea.value);
        }
      });
    });
  }

  /** Close a tab by index, as its `×` does. The e2e specs drive it on the view. */
  closeTab(index: number): void {
    this.chatTabs.closeTab(index);
  }

  /** Public entry for the "New conversation" command: fresh session in the active tab. */
  async startNewConversation(): Promise<void> {
    await this.newSession();
  }

  private buildLayout(): void {
    const layout = buildChatLayout({
      app: this.app,
      component: this,
      contentEl: this.contentEl,
      registerDomEvent: (el, type, handler) => this.registerDomEvent(el, type, handler),
      register: (cleanup) => this.register(cleanup),
      callbacks: {
        renderEmptyState: () => this.renderEmptyState(),
        beginEdit: (index, text, el) => this.beginEdit(index, text, el),
        retryLast: () => void this.retryLast(),
        abortSubagentChild: (id) => this.service.abortSubagentChild(id),
        openSubagentReport: (artifactId, title) => {
          const service = this.service;
          new SubagentReportModal(this.app, title, () => service.readArtifactText(artifactId)).open();
        },
        isSubagentRunning: (childId) => this.service.isSubagentRunning(childId),
        loadSubagentTimeline: async (artifactId) => {
          const parsed: unknown = JSON.parse(await this.service.readArtifactText(artifactId));
          return Array.isArray(parsed) ? (parsed as SubagentTranscriptEntry[]) : [];
        },
        chooseAutocomplete: (item, run) => this.chooseAutocomplete(item, run),
        flushAutocomplete: () => this.composer.flushAutocomplete(),
        submit: (source) => void this.submit(source),
        stopActiveTurn: () => this.stopActiveTurn(),
        cancelEditing: () => this.cancelEditing(),
        recallHistory: (direction) => this.recallHistory(direction),
        resetHistoryNav: () => this.resetHistoryNav(),
        scheduleAutocomplete: () => this.scheduleAutocomplete(),
        cancelAutocomplete: () => this.cancelAutocomplete(),
        handleDrop: (event) => this.handleDrop(event),
        cycleEffort: () => void this.cycleEffort(),
        attach: () => this.composer.openMentionPicker(),
        toggleMode: () => this.toggleMode(),
        switchModel: () => void this.switchModel(),
        addTab: () => void this.chatTabs.addTab(),
        openHistory: () => void this.actions.createSessionWorkflow().run(""),
        isEditing: () => this.composer.isEditing,
        isStreaming: () => this.service.isStreaming(),
        isTurnInFlight: () => this.service.isTurnInFlight(),
        reconcileQueuedInput: (value, event) => this.reconcileQueuedInput(value, event),
      },
    });
    this.messagesEl = layout.messagesEl;
    // The empty state renders into messagesEl, so it needs the field set first.
    this.renderEmptyState();
    this.transcript = layout.transcript;
    this.tabHeader = layout.tabHeader;
    this.chipsEl = layout.chipsEl;
    this.fieldEl = layout.fieldEl;
    this.inputEl = layout.inputEl;
    this.wireComposerKeyScope(this.inputEl);
    this.modeToggleEl = layout.modeToggleEl;
    this.modeIconEl = layout.modeIconEl;
    this.modeLabelEl = layout.modeLabelEl;
    this.menu = layout.menu;
    this.sendButton = layout.sendButton;
    this.stopButton = layout.stopButton;
    this.statusEl = layout.statusEl;
    this.editCancelEl = layout.editCancelEl;
    this.modelPillEl = layout.modelPillEl;
    this.effortKnobEl = layout.effortKnobEl;
    this.contextEl = layout.contextEl;
    this.contextRingEl = layout.contextRingEl;
    this.contextPercentEl = layout.contextPercentEl;
    this.sessionCostEl = layout.sessionCostEl;
  }

  /** Keep the queued-prompt chip in step with real typing, but not IME composition. */
  private reconcileQueuedInput(value: string, inputEvent: UIEvent): void {
    this.chrome.syncSendAvailability();
    if (!this.state.queuedPromptArmed || (inputEvent.instanceOf(InputEvent) && inputEvent.isComposing)) return;
    const text = value.trim();
    if (!text) {
      this.state.queuedPromptArmed = false;
      this.statusEl.setText("");
      this.syncChrome();
      this.renderChips();
    } else if (text !== this.composer.pendingChipPreview) {
      this.renderChips();
    }
  }

  /** The one gate for the Safe <-> YOLO toggle; `setMode` refuses while a turn is starting or running. */
  private async toggleMode(): Promise<void> {
    const target = this.plugin.mode === "yolo" ? "safe" : "yolo";
    const blocked = validateModeTransition(this.plugin.isAnyViewInFlight() || this.chatTabs.isAnyTabInFlight());
    if (blocked) {
      showNotice(blocked);
      return;
    }
    if (target === "yolo" && this.plugin.settings.approval.confirmYolo !== false) {
      const { confirmed, checked } = await confirmWithOption(this.app, {
        title: "Switch to YOLO?",
        message:
          "YOLO runs vault changes without asking. A per-tool or MCP server Ask or Deny, and a recursive folder delete, " +
          "still apply. The chat returns to Safe when Obsidian restarts.",
        confirmText: "Switch to YOLO",
        checkboxLabel: "Don't ask again",
      });
      if (!confirmed) return;
      if (checked) {
        try {
          await this.plugin.settingsStore.update((settings) => {
            settings.approval.confirmYolo = false;
          });
        } catch (error) {
          showErrorNotice(`Could not save the YOLO confirmation choice: ${errorMessage(error)}`);
        }
      }
    }
    await this.setMode(target);
  }

  private renderEmptyState(): void {
    this.emptyStateEl = acHook(this.messagesEl.createDiv({ cls: "agentic-chat-empty" }), "empty");
    const icon = this.emptyStateEl.createDiv({ cls: "agentic-chat-empty-icon", attr: { "aria-hidden": "true" } });
    setIcon(icon, "sparkles");
    this.emptyStateEl.createEl("h2", { cls: "agentic-chat-empty-title", text: "What should we work on?" });
    this.emptyStateEl.createEl("p", {
      cls: "agentic-chat-empty-text",
      text: "I can search, read, and edit your vault. In Safe mode you approve every change. Type / for commands or @ to attach a note.",
    });
  }

  private clearEmptyState(): void {
    this.emptyStateEl?.detach();
    this.emptyStateEl = null;
  }

  // S4: all mode mutations (toggle, settings tab) funnel through
  // validateModeTransition + resolveModeTransition so the two surfaces stay
  // atomically in sync (Codex ThreadSettingsOverrides pattern).

  private async setMode(mode: AgentMode): Promise<boolean> {
    const current = this.plugin.mode;
    const blocked = validateModeTransition(this.plugin.isAnyViewInFlight() || this.chatTabs.isAnyTabInFlight());
    if (blocked) {
      // A notice, not a chat entry: it is no longer true when the turn ends.
      if (current !== mode) showNotice(blocked);
      return false;
    }
    if (current === mode) return false;
    const transition = resolveModeTransition(current, mode);
    if (!transition) return false;
    if (!this.plugin.setMode(transition.nextMode)) return false;
    // Repaint the whole chrome so the Safe↔YOLO segment + aria-checked flip
    // instantly on every view (syncChrome calls syncControls).
    this.syncChrome();
    return true;
  }

  isStreaming(): boolean {
    return this.chatTabs.isAnyTabStreaming();
  }

  /** Whether any tab in this leaf has a turn preparing or running, or a background subagent still runs. */
  isTurnInFlight(): boolean {
    return this.chatTabs.isAnyTabInFlight();
  }

  /** S4: called by the plugin after any persisted mode change (e.g. settings tab) so every leaf reflects the single source atomically. */
  refreshModeFromSettings(): void {
    // "Allow in this chat" lasts until the switch to Safe, with or without a call in between (A5).
    if (this.plugin.mode === "safe") for (const tab of this.tabs) tab.service.clearChatGrants();
    this.syncChrome();
  }

  /**
   * Reflect settings (e.g. changed via the settings tab) back into the composer
   * toggle, and disable it while a turn is starting or running so the posture
   * can't drift from the prompt/policy the in-flight turn started under.
   */
  private syncControls(): void {
    if (!this.modeToggleEl) return;
    const mode = this.plugin.mode;
    const busy = this.plugin.isAnyViewInFlight() || this.chatTabs.isAnyTabInFlight();
    this.modeToggleEl.toggleClass("is-active", mode === "yolo");
    this.modeToggleEl.toggleClass("is-disabled", busy);
    this.modeToggleEl.setAttr("aria-checked", String(mode === "yolo"));
    const modeName = mode === "yolo" ? "YOLO" : "Safe";
    this.modeToggleEl.setAttr("aria-label", `Permission mode: ${modeName}`);
    // Phones hide the label, so the icon itself must carry Safe vs YOLO.
    if (this.modeIconEl) setIcon(this.modeIconEl, MODES[mode].icon);
    this.modeLabelEl?.setText(modeName);
    // Effort can't change mid-turn (it would disagree with the in-flight request).
    this.effortKnobEl?.toggleClass("is-disabled", busy);
  }

  private syncChrome(): void {
    this.chrome.syncChrome();
    this.transcript.setRetryNotice(this.service.getRetryNotice());
  }

  private syncEffortKnob(): void {
    this.chrome.syncEffortKnob();
  }

  private async submit(source: ComposerSubmitSource): Promise<void> {
    this.cancelAutocomplete();
    this.menu.hide();
    await this.turn.submit(source);
  }

  /** Stop the turn and cancel the composer hold, keeping the draft for a new send. */
  private stopActiveTurn(): void {
    this.turn.stopActiveTurn();
  }

  private async flushQueuedPromptIfReady(): Promise<void> {
    await this.turn.flushQueuedPromptIfReady();
  }

  /** Rewind to `index`, drop that turn and everything after, then send the edit. */
  private async editAndResend(index: number, text: string): Promise<void> {
    await this.turn.editAndResend(index, text);
  }

  private async sendPrompt(text: string): Promise<void> {
    await this.turn.sendPrompt(text);
  }

  private async steerActiveTurn(text: string): Promise<void> {
    await this.turn.steerActiveTurn(text);
  }

  /** Re-run the conversation's last user turn (inline "Ask again" action). */
  private async retryLast(): Promise<void> {
    await this.turn.retryLast();
  }

  private async handleSlashCommand(raw: string): Promise<boolean> {
    return this.actions.handleSlashCommand(raw);
  }

  /** Narrow view of this view for the slash handler modules. */
  private slashContext: SlashContext | undefined;

  private get slashCtx(): SlashContext {
    // A real object (not a cast of `this`), so the compiler checks every member.
    // State members are accessors: handlers must see and set the live view state.
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- accessors below read live view state
    const view = this;
    return (this.slashContext ??= {
      get service() { return view.service; },
      get plugin() { return view.plugin; },
      get app() { return view.app; },
      get inputEl() { return view.inputEl; },
      get activeNotePath() { return view.activeNotePath; },
      register: (cleanup) => view.register(cleanup),
      clearEmptyState: () => view.clearEmptyState(),
      renderInfoMessage: (title, entries) => view.renderInfoMessage(title, entries),
      renderDoctorReport: (report) => {
        renderDoctorPanel(view.messagesEl, report);
        view.scrollToBottom({ force: true });
      },
      renderActionList: (title, subtitle, items) => view.renderActionList(title, subtitle, items),
      renderErrorMessage: (message) => view.renderErrorMessage(message),
      showServiceError: () => view.showServiceError(),
      renderOutgoingUserMessage: (text, attachments, images, pendingMessageEnd) =>
        view.renderOutgoingUserMessage(text, attachments, images, pendingMessageEnd),
      renderTranscript: (messages) => view.renderTranscript(messages),
      showCompactionResult: (result) => view.transcript.showCompactionResult(result),
      syncChrome: () => view.syncChrome(),
      setComposerValue: (text) => view.setComposerValue(text),
      createSessionWorkflow: () => view.actions.createSessionWorkflow(),
      createSessionActivationCoordinator: () => view.createSessionActivationCoordinator(),
      workflowRenderer: () => view.actions.workflowRenderer(),
      clearAllSessions: () => view.actions.clearAllSessions(),
      loadSession: (path) => view.actions.loadSession(path),
      deleteSessionFromList: (path) => view.actions.deleteSessionFromList(path),
    });
  }

  private createSessionActivationCoordinator(): SessionActivationCoordinator {
    return new SessionActivationCoordinator({
      setMuteNotifications: (muted) => {
        this.chrome.setMuteNotifications(muted);
      },
      resetUsageNotifications: (muteExisting) => this.chrome.resetUsageNotifications(muteExisting),
      resetUiState: (options) => this.resetSessionUiState(options),
      messages: () => this.service.getMessages(),
      renderTranscript: (messages) => this.renderTranscript(messages),
      syncActiveNote: () => this.syncActiveNote(),
      syncTabStrip: () => this.syncTabStrip(),
      syncChrome: () => this.syncChrome(),
      flushQueuedPromptIfReady: () => this.flushQueuedPromptIfReady(), seedHistory: () => this.state.history.load(sentHistoryFromMessages(this.service.getMessages())),
    });
  }

  private resetSessionUiState(options: SessionUiResetOptions): void {
    resetChatTabState(this.state, options);
    if (options.editing) this.endEditing(false);
    if (options.bubble) this.transcript.forgetBubble();
    if (options.queuedPrompt) this.clearQueuedPrompt();
  }

  /** Composer effort knob: cycle to the next supported reasoning level. */
  private async cycleEffort(): Promise<void> {
    if (this.service.isTurnInFlight()) return;
    const levels = this.service.getActiveThinkingLevels();
    if (levels.length <= 1) {
      this.syncEffortKnob();
      showErrorNotice("Current model does not expose alternate reasoning effort levels.");
      return;
    }
    const current = this.service.getActiveThinkingLevel();
    const index = levels.indexOf(current);
    const next = levels[(index + 1) % levels.length];
    try {
      await persistEffortLevel(this.slashCtx, next);
    } catch {
      // persistEffortLevel already rolled the knob back to the saved level.
      showErrorNotice("Could not save effort level.");
    }
  }

  /** Render a collapsible info block in the transcript (not sent to the model). */
  private renderInfoMessage(title: string, entries: Array<[string, string]>): void {
    renderInfoPanel(this.messagesEl, title, entries);
    this.scrollToBottom({ force: true });
  }

  /** Render a collapsible block whose rows are clickable buttons (e.g. the skill picker). */
  private renderActionList(title: string, subtitle: string, items: ActionRow[]): void {
    renderActionPanel(this.messagesEl, title, subtitle, items);
    this.scrollToBottom();
  }

  private showServiceError(): void {
    // A failed model call shows in its assistant bubble; the panel is only for
    // errors that belong to no message (#426 item 8).
    const error = this.service.getError({ turns: false });
    if (error && !this.service.isStreaming()) this.renderErrorMessage(error);
  }

  /** Render an error block in the transcript (not sent to the model). */
  private renderErrorMessage(message: string): void {
    this.clearEmptyState();
    renderErrorPanel(this.messagesEl, message);
    this.scrollToBottom();
  }

  private newSession(): Promise<void> { return this.actions.newSession(); }

  /** Delete from the history list; only the active session swaps under us. */
  private deleteSessionFromList(path: string): Promise<void> { return this.actions.deleteSessionFromList(path); }

  /**
   * Clear all conversations; the active session is replaced afterwards.
   * Returns -1 on failure so the caller does not report success or reset the
   * transcript after a failed clear.
   */
  private async clearAllSessions(): Promise<number> {
    return this.actions.clearAllSessions();
  }

  private async loadSession(path: string): Promise<void> {
    await this.actions.loadSession(path);
  }

  private switchModel(): Promise<void> { return this.actions.switchModel(); }

  private handleAgentEvent(event: AgentEvent): void {
    this.turn.handleAgentEvent(event);
  }

  // --- transcript entry points (the TranscriptView owns the pane) ---

  private renderTranscript(messages: AgentMessage[]): void {
    this.transcript.renderTranscript(messages, this.service.approvalRecords(), this.service.agentProblems());
  }

  private renderOutgoingUserMessage(
    text: string,
    attachments: ContextAttachment[],
    images?: ImageContent[],
    pendingMessageEnd = true, editIndex?: number,
  ): () => void {
    return this.transcript.renderOutgoingUserMessage(text, attachments, images, pendingMessageEnd, editIndex);
  }

  private scrollToBottom(options: { force?: boolean } = {}): void {
    this.transcript.scrollToBottom(options);
  }
}
