import { describe, expect, it, vi } from "vitest";
import { TranscriptView } from "../../../src/ui/transcript-view";

const message = { role: "user", content: [{ type: "text", text: "also this" }], timestamp: 1 } as never;

function view(drawnAtSend: boolean) {
  const calls: string[] = [];
  const transcript = Object.assign(Object.create(TranscriptView.prototype) as object, {
    pendingUserSlots: { take: () => drawnAtSend },
    attachedSources: new Set<string>(),
    runStartedAt: 100,
    renderSubagentReport: () => false,
    collectAttached: () => (calls.push("attachments"), []),
    finishTurn: () => calls.push("close the turn above"),
    renderUserMessage: () => calls.push("message"),
    waitingBubble: null,
    bubble: null,
    turnBubbles: [],
  }) as unknown as TranscriptView;
  return { transcript, calls };
}

describe("a message the running turn took", () => {
  it("closes the steps above it, so the later ones land below as a redraw shows them", () => {
    const { transcript, calls } = view(false);
    transcript.endUserMessage(message);
    // Its sources belong to the answer that follows, as on a redraw.
    expect(calls).toEqual(["close the turn above", "attachments", "message"]);
    // The later steps keep counting from the turn's start.
    expect(transcript.turnClock).toBe(100);
  });

  it("takes back the bubble a redraw mounted above it", () => {
    const { transcript } = view(false);
    const waiting = { discard: vi.fn() };
    Object.assign(transcript, { waitingBubble: waiting, bubble: waiting, turnBubbles: [waiting] });
    transcript.endUserMessage(message);
    expect(waiting.discard).toHaveBeenCalledOnce();
    // The answer gets a bubble of its own, below the message.
    expect(transcript.bubble).toBeNull();
    expect(transcript.turnBubbles).toEqual([]);
  });

  it("leaves a message alone that was drawn when it was sent", () => {
    const { transcript, calls } = view(true);
    transcript.endUserMessage(message);
    expect(calls).toEqual(["attachments"]);
  });
});
