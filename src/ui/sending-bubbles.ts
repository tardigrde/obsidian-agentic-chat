type Draw = () => (() => void) | undefined;

/** The message of a send that still prepares: a bubble at once, per tab, until the turn takes it or gives it back. */
export class SendingBubbles {
  private readonly pending = new WeakMap<object, { draw: Draw; remove?: () => void }>();

  constructor(private readonly current: () => object, private readonly beforeDraw: () => void) {}

  /** Hold one tab's message and show it if the tab is on screen. The result takes away this send's bubble only. */
  add(key: object, draw: Draw, visible: boolean): () => void {
    const own = { draw };
    this.pending.set(key, own);
    if (visible) this.show();
    return () => {
      if (this.pending.get(key) === own) this.drop(key);
    };
  }

  /** Draw the message of the tab on screen; a rebuild of the chat calls this again. */
  show(): void {
    const entry = this.pending.get(this.current());
    if (!entry) return;
    this.beforeDraw();
    entry.remove = entry.draw();
  }

  drop(key: object = this.current()): void {
    this.pending.get(key)?.remove?.();
    this.pending.delete(key);
  }
}
