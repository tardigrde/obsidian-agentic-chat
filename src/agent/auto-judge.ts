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
} from "./auto-mode";
import { autoHistory } from "./auto-history";
import { askAutoModel, type AutoRequestOptions } from "./auto-request";

const FAILURES_BEFORE_NOTICE = 3;

export const AUTO_ALLOW_REASON = "Allowed by Auto.";

/** Why Auto leaves the card: the weakest answer, no answer, or no check. */
export type AutoCardCause = AutoQuestionId | AutoSkipCause | "failed" | "provider" | "spend-cap" | "new-message";

export interface AutoVerdict {
  allowed: boolean;
  /** Set when `allowed` is false. */
  cause?: AutoCardCause;
  answers?: AutoAnswers;
  costUsd?: number;
}

export type AutoCheck = (call: AutoCall & { id: string }, signal?: AbortSignal) => Promise<AutoVerdict>;

/** What a check reads at that moment. */
export interface AutoCheckContext {
  messages: readonly AgentMessage[];
  denials: ReadonlyMap<string, ReadonlySet<string>>;
  queued: readonly string[];
  /** The key and transport of the chat's own OpenRouter profile; undefined with another provider or no key. */
  request?: Omit<AutoRequestOptions, "signal">;
}

export interface AutoJudgeOptions {
  getContext: () => AutoCheckContext;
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
    const { messages, denials, queued, request } = options.getContext();
    if (!request) return { allowed: false, cause: "provider" };
    if (options.isCapped()) return { allowed: false, cause: "spend-cap" };
    const built = buildAutoState(autoHistory({ messages, pendingCallId: call.id, denials, queued }), call);
    if ("skip" in built) return { allowed: false, cause: built.skip };
    const { answers, costUsd, error } = await askAutoModel(built.state, { ...request, ...(signal ? { signal } : {}) });
    if (costUsd > 0) options.recordCost(costUsd);
    const cost = costUsd > 0 ? { costUsd } : {};
    // A Stop is not a failure of the model.
    if (signal?.aborted) return { allowed: false, cause: "failed", ...cost };
    if (!answers) return { ...failed(error), ...cost };
    failures = 0;
    if (autoAllows(call.tool, autoScore(answers))) {
      // The model did not see what the user wrote while it answered: "stop, not that file".
      const wrote = options.getContext().queued.some((text, index) => text !== queued[index]);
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
