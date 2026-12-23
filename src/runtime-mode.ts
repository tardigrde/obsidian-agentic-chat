import { type AgentMode, DEFAULT_MODE, resolveModeTransition, validateModeTransition } from "./agent/modes";

export interface ModeView {
  /** The mode changed. A change to Safe ends the chat grants. */
  refreshModeFromSettings(): void;
  /** Paint the mode control again; the mode is the same. */
  syncControls(): void;
}

export interface RuntimeModeHost {
  /** Whether any chat view has a turn preparing or running. */
  isBusy(): boolean;
  /** Whether the Auto experiment is on. */
  isAutoOn(): boolean;
  /** Every open chat view. */
  views(): readonly ModeView[];
}

/**
 * The one mode every chat view and agent service reads. Safe at each start, and
 * never saved. A view or a listener that fails cannot stop the others, a mode
 * change, or the settings save that calls {@link settingsChanged}.
 */
export class RuntimeMode {
  private mode: AgentMode = DEFAULT_MODE;
  private readonly listeners = new Set<(mode: AgentMode) => void>();

  constructor(private readonly host: RuntimeModeHost) {}

  get current(): AgentMode {
    return this.mode;
  }

  /** False means no change landed: a turn runs, the mode is the same, or Auto's experiment is off. */
  set(target: AgentMode): boolean {
    if (validateModeTransition(this.host.isBusy())) return false;
    if (target === "auto" && !this.host.isAutoOn()) return false;
    const transition = resolveModeTransition(this.mode, target);
    if (!transition) return false;
    this.apply(transition.nextMode);
    return true;
  }

  /** The mode control follows the Auto experiment, and Auto ends with it, also during a turn. */
  settingsChanged(): void {
    if (this.mode === "auto" && !this.host.isAutoOn()) this.apply(DEFAULT_MODE);
    else this.eachView((view) => view.syncControls());
  }

  /** Returns an unsubscribe function. */
  onChange(listener: (mode: AgentMode) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private apply(mode: AgentMode): void {
    this.mode = mode;
    this.eachView((view) => view.refreshModeFromSettings());
    this.listeners.forEach((listener) => this.guard(() => listener(mode)));
  }

  private eachView(run: (view: ModeView) => void): void {
    this.guard(() => this.host.views().forEach((view) => this.guard(() => run(view))));
  }

  private guard(run: () => void): void {
    try {
      run();
    } catch (error: unknown) {
      console.warn("Agentic chat: mode change listener failed", error);
    }
  }
}
