import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ActionAuditAutoCheck } from "./action-audit-types";
import {
  AUTO_MODEL_ID,
  autoAllows,
  autoScore,
  buildAutoState,
  weakestAnswer,
  type AutoAnswers,
  type AutoCall,
  type AutoQuestionId,
  type AutoSkipCause,
  type AutoState,
} from "./auto-mode";
import type { ChatChanges } from "./auto-effect";
import { autoHistory, type Denials } from "./auto-history";

const FAILURES_BEFORE_NOTICE = 3;

export const AUTO_ALLOW_REASON = "Allowed by Auto.";

/** Why Auto leaves the card: the weakest answer, no answer, or no check. */
export type AutoCardCause = AutoQuestionId | AutoSkipCause | "failed" | "provider" | "spend-cap" | "new-message";

export interface AutoClassification {
  answers?: AutoAnswers;
  costUsd: number;
  error?: string;
}

/** Provider-agnostic decision classifier seam consumed by the Auto judge. */
export type AutoClassifier = (state: AutoState, signal?: AbortSignal) => Promise<AutoClassification>;

export interface AutoVerdict {
  allowed: boolean;
  /** Set when `allowed` is false. */
  cause?: AutoCardCause;
  answers?: AutoAnswers;
  costUsd?: number;
}

/** `changes`: what the calls of this chat changed so far. */
export type AutoCheck = (call: AutoCall & { id: string; changes?: ChatChanges }, signal?: AbortSignal) => Promise<AutoVerdict>;

/** What a check reads at that moment. */
export interface AutoCheckContext {
  messages: readonly AgentMessage[];
  denials: Denials;
  queued: readonly string[];
  /** Bound classifier for this chat's provider/credentials; undefined when Auto cannot check. */
  classify?: AutoClassifier;
}

export interface AutoJudgeOptions {
  getContext: () => AutoCheckContext;
  /** Monotonic user-input revision; any bump while the check runs vetoes an Auto allow. */
  getInputVersion?: () => number;
  /** True while user input is still preparing asynchronously before entering the queue. */
  isPreparingInput?: () => boolean;
  recordCost: (usd: number) => void;
  /** The chat reached its spend cap: no more paid checks. */
  isCapped: () => boolean;
  /** The model could not be reached several times in a row. */
  onUnreachable: () => void;
}

/** Decides whether a call that would ask can run without its card. It only ever allows, or leaves the card. */
export function createAutoJudge(options: AutoJudgeOptions): AutoCheck {
  let failures = 0;
  const failed = (error: string | undefined): AutoVerdict => {
    failures += 1;
    console.warn(`Agentic Chat: Auto could not check a call. ${error ?? ""}`);
    if (failures === FAILURES_BEFORE_NOTICE) options.onUnreachable();
    return { allowed: false, cause: "failed" };
  };
  const judge: AutoCheck = async (call, signal) => {
    const versionBefore = options.getInputVersion?.() ?? 0;
    const { messages, denials, queued, classify } = options.getContext();
    if (!classify) return { allowed: false, cause: "provider" };
    if (options.isCapped()) return { allowed: false, cause: "spend-cap" };
    if (options.isPreparingInput?.()) return { allowed: false, cause: "new-message" };
    const built = buildAutoState(autoHistory({ messages, pendingCallId: call.id, denials, queued }), call);
    if ("skip" in built) return { allowed: false, cause: built.skip };
    const { answers, costUsd, error } = await classify(built.state, signal);
    if (costUsd > 0) options.recordCost(costUsd);
    const cost = costUsd > 0 ? { costUsd } : {};
    // A Stop is not a failure of the model.
    if (signal?.aborted) return { allowed: false, cause: "failed", ...cost };
    if (!answers) return { ...failed(error), ...cost };
    failures = 0;
    if (autoAllows(call.tool, autoScore(answers))) {
      // The model did not see what the user wrote while it answered: "stop, not that file".
      const wrote =
        options.isPreparingInput?.() === true ||
        (options.getInputVersion?.() ?? 0) !== versionBefore ||
        options.getContext().queued.some((text, index) => text !== queued[index]);
      return wrote ? { allowed: false, cause: "new-message", answers, ...cost } : { allowed: true, answers, ...cost };
    }
    return { allowed: false, cause: weakestAnswer(answers), answers, ...cost };
  };
  // A message this build cannot read must cost the user a card, not the turn.
  return (call, signal) => judge(call, signal).catch((error: unknown) => failed(error instanceof Error ? error.message : String(error)));
}

/** What the audit record keeps of a check. */
export function autoAuditFields({ cause, answers, costUsd }: AutoVerdict): ActionAuditAutoCheck {
  return { model: AUTO_MODEL_ID, ...(cause ? { cause } : {}), ...(answers ? { answers } : {}), ...(costUsd !== undefined ? { costUsd } : {}) };
}
