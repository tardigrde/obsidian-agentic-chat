/**
 * The user bubbles this view drew itself and whose message_end has not arrived yet.
 * The message_end of such a bubble must not draw it twice. A command that ends
 * without sending a prompt gives its slot back: no message_end will ever claim it,
 * and a slot left behind would swallow the next real user message.
 */
export class PendingUserSlots {
  private slots: object[] = [];

  /** A bubble was drawn locally; the returned function gives the slot back if it is still unclaimed. */
  add(): () => void {
    const slot = {};
    this.slots.push(slot);
    return () => {
      this.slots = this.slots.filter((entry) => entry !== slot);
    };
  }

  /** A user message_end arrived: true when it belongs to a bubble drawn locally. */
  take(): boolean {
    return this.slots.shift() !== undefined;
  }

  clear(): void {
    this.slots = [];
  }
}
