import type { AskUserRequest } from "../tools/ask-user-tool";
import { acHook } from "./test-hooks";

export interface AskUserPrompt {
  el: HTMLElement;
  answer: Promise<string>;
  focus: () => void;
}

/**
 * The inline ask_user card: question, optional choices, and a text box. The
 * caller owns where the element sits, so a tab switch can mount it again while
 * the tool waits for the answer.
 */
export function createAskUserPrompt(
  parent: HTMLElement,
  request: AskUserRequest,
  signal?: AbortSignal,
  onSettled?: () => void,
): AskUserPrompt {
  const el = acHook(parent.createDiv({ cls: ["agentic-chat-message", "agentic-chat-info", "agentic-chat-ask-user"] }), "ask-user");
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
  const focus = (): void => {
    textarea.focus();
  };

  const answer = new Promise<string>((resolve, reject) => {
    let settled = false;
    const cleanup = () => signal?.removeEventListener("abort", onAbort);
    const settle = (value: string) => {
      const trimmed = value.trim();
      if (!trimmed || settled) {
        if (!settled) answerState.setText("Write an answer first.");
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
      onSettled?.();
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
      onSettled?.();
      reject(new Error("ask_user was cancelled."));
    };

    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    if (choices) {
      for (const choice of request.choices) {
        acHook(choices.createEl("button", { cls: "agentic-chat-ask-choice", text: choice }), "ask-choice").addEventListener("click", () => settle(choice));
      }
    }
    submit.addEventListener("click", () => settle(textarea.value));
    textarea.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        settle(textarea.value);
      }
    });
  });

  return { el, answer, focus };
}
