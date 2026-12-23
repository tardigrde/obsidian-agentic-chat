import { type AgentMode, DEFAULT_MODE, resolveModeTransition, validateModeTransition } from "./agent/modes";

export interface RuntimeModeHost {
  /** Whether any chat view has a turn preparing or running. */
  isBusy(): boolean;
  /** Whether the Auto experiment is on. */
  isAutoOn(): boolean;
  /** The mode changed: every open chat view follows it. A change to Safe ends the chat grants. */
  refreshViews(): void;
  /** Paint the mode control again; the mode is the same. */
  repaintControls(): void;
}

/**
 * The one mode every chat view and agent service reads. Safe at each start, and
 * never saved. A view or a listener that fails cannot stop a mode change or the
 * settings save that calls {@link settingsChanged}.
 */
export class RuntimeMode {
  private mode: AgentMode = DEFAULT_MODE;
  private readonly listeners = new Set<(mode: AgentMode) => void>();

  constructor(private readonly host: RuntimeModeHost) {}

  get current(): AgentMode {
    return this.mode;
  }

  /** Callers validate streaming before asking; false means no change landed. */
  set(target: AgentMode): boolean {
    if (validateModeTransition(this.host.isBusy())) return false;
    const transition = resolveModeTransition(this.mode, target);
    if (!transition) return false;
    this.apply(transition.nextMode);
    return true;
  }

  /** The mode control follows the Auto experiment, and Auto ends with it, also during a turn. */
  settingsChanged(): void {
    if (this.mode === "auto" && !this.host.isAutoOn()) this.apply(DEFAULT_MODE);
    else this.guard(() => this.host.repaintControls());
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
    this.guard(() => this.host.refreshViews());
    this.listeners.forEach((listener) => this.guard(() => listener(mode)));
  }

  private guard(run: () => void): void {
    try {
      run();
    } catch (error: unknown) {
      console.warn("Agentic chat: mode change listener failed", error);
    }
  }
}
