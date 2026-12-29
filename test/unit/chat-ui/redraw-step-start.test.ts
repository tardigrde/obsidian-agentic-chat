import { describe, expect, it, vi } from "vitest";
import { TranscriptView } from "../../../src/ui/transcript-view";

/** A view whose open turn already holds rows for `running` calls. */
function view(running: string[]) {
  const startStep = vi.fn();
  const transcript = Object.assign(Object.create(TranscriptView.prototype) as object, {
    turnSegments: [{ isRunning: (id: string) => running.includes(id) }],
    ensureBubble: () => ({ startStep }),
    placeTextAfter: () => null,
  }) as unknown as TranscriptView;
  return { transcript, startStep };
}

describe("a call that starts after a redraw already drew its row", () => {
  it("adds no second row", () => {
    const { transcript, startStep } = view(["call_2"]);
    transcript.startStep("call_2", "write", "{}");
    expect(startStep).not.toHaveBeenCalled();
  });

  it("adds the row of a call that has none running", () => {
    const { transcript, startStep } = view(["call_1"]);
    transcript.startStep("call_2", "write", "{}");
    expect(startStep).toHaveBeenCalledOnce();
  });
});
