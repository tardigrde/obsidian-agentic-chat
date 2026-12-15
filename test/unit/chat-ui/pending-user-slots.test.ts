import { describe, expect, it } from "vitest";
import { PendingUserSlots } from "../../../src/ui/pending-user-slots";

describe("PendingUserSlots", () => {
  it("a message_end claims the oldest bubble drawn locally, in order", () => {
    const slots = new PendingUserSlots();
    slots.add();
    slots.add();
    expect(slots.take()).toBe(true);
    expect(slots.take()).toBe(true);
    expect(slots.take()).toBe(false);
  });

  it("giving a slot back removes that slot only", () => {
    const slots = new PendingUserSlots();
    const releaseFirst = slots.add();
    slots.add();
    releaseFirst();
    expect(slots.take()).toBe(true);
    expect(slots.take()).toBe(false);
  });

  it("giving a slot back after its message_end claimed it takes nothing else", () => {
    const slots = new PendingUserSlots();
    const release = slots.add();
    slots.add();
    expect(slots.take()).toBe(true);
    release();
    expect(slots.take()).toBe(true);
    expect(slots.take()).toBe(false);
  });

  it("giving a slot back twice removes it once", () => {
    const slots = new PendingUserSlots();
    const release = slots.add();
    slots.add();
    release();
    release();
    expect(slots.take()).toBe(true);
    expect(slots.take()).toBe(false);
  });

  it("clear drops every slot", () => {
    const slots = new PendingUserSlots();
    slots.add();
    slots.add();
    slots.clear();
    expect(slots.take()).toBe(false);
  });
});
