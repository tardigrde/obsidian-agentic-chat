import { describe, expect, it, vi } from "vitest";
import { ActivityLine } from "../../../src/ui/activity-line";

/** Stands in for any element the result section builds. */
const anyElement = (): unknown => new Proxy(() => anyElement(), { get: () => anyElement() });

/** A live line that holds one ask_user step, with no DOM. */
function lineWithQuestion() {
  const remove = vi.fn();
  const step = {
    name: "ask_user",
    row: { dataset: {}, removeClass: () => {}, addClass: () => {}, toggleClass: () => {}, setAttribute: () => {} },
    time: { setText: () => {} },
    head: anyElement(),
    icon: anyElement(),
    detail: {
      querySelector: (selector: string) => (selector === ".agentic-chat-step-ask-user" ? { remove } : null),
      createDiv: () => anyElement(),
    },
    startedAt: 0,
  };
  const line = Object.assign(Object.create(ActivityLine.prototype) as object, {
    steps: new Map([["call-1", step]]),
    stepSourcePath: new Map(),
    childViews: new Map(),
    sourcePathsValue: new Set(),
    options: { live: true },
    syncStepIcon: () => {},
    syncExpandable: () => {},
    openFailedStep: () => {},
    refresh: () => {},
  });
  return { line: line as unknown as Pick<ActivityLine, "endStep">, remove };
}

describe("a question's step row once the call ended", () => {
  // A chat drawn from its history has no such block, and "waiting for user" is over.
  it.each([
    ["answered", false],
    ["cancelled by Stop", true],
  ])("drops the waiting block when %s", (_how, isError) => {
    const { line, remove } = lineWithQuestion();
    line.endStep("call-1", "done", isError);
    expect(remove).toHaveBeenCalled();
  });
});
