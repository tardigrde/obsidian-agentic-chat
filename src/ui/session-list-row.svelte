<script lang="ts">
  import { type Modal, Scope, setIcon } from "obsidian";
  import { flushSync } from "svelte";
  import type { SessionInfo } from "../session/session-manager";
  import { resolveSessionRename, sessionRenameDraft, type SessionRowState } from "./session-list-state";

  interface Props {
    row: SessionRowState;
    modal: Modal;
    load: (session: SessionInfo) => void;
    /** Saves the name and reports its own failure. */
    rename: (session: SessionInfo, name: string) => Promise<void>;
    remove: (session: SessionInfo, title: string) => Promise<void>;
  }

  let { row, modal, load, rename, remove }: Props = $props();
  // An unreadable file or one from a newer format can only be deleted: it
  // cannot load here, and a rename appends to a file this build cannot read.
  const loadable = $derived(!row.session.unreadable && row.session.newerVersion === undefined);
  /** The text the rename field starts with; null while the row shows its title. */
  let draft = $state<string | null>(null);

  // Keyboard users (chaos A2): the row is a button; Enter or Space loads it.
  function loadOnKey(event: KeyboardEvent): void {
    // Only keys aimed at the row: the rename input inside it bubbles here too.
    if (event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " ")) return;
    event.preventDefault();
    load(row.session);
  }

  function beginRename(): void {
    // A rename is already in progress on this row: keep what the user typed.
    if (draft !== null) return;
    // Draw the field now, so it has the focus before the next key.
    flushSync(() => (draft = sessionRenameDraft(row.session)));
  }

  /**
   * The rename commits on an explicit act: Enter or Escape, focus moving to
   * another element, or a click elsewhere in the modal. A blur that moves focus
   * nowhere (switching apps, a frame settling) does not (#426 item 9).
   *
   * Direct listeners: Svelte handles `onkeydown` on the modal content, after
   * the key already left the field, and Escape must not get out.
   */
  function renameField(input: HTMLInputElement): () => void {
    let committed = false;
    const commit = async (save: boolean): Promise<void> => {
      if (committed) return;
      committed = true;
      release();
      const next = resolveSessionRename(row.session, input.value, save);
      if (next !== null) await rename(row.session, next);
      draft = null;
    };
    const clickAway = (event: PointerEvent): void => {
      if (event.target !== input) void commit(true);
    };
    input.addEventListener("click", (event) => event.stopPropagation());
    input.addEventListener("keydown", (event) => {
      event.stopPropagation();
      // An IME uses Enter/Escape to confirm or cancel its candidate; the rename must wait.
      if (event.isComposing) return;
      if (event.key !== "Enter" && event.key !== "Escape") return;
      event.preventDefault();
      void commit(event.key === "Enter");
    });
    input.addEventListener("focusout", (event) => {
      if (event.relatedTarget) void commit(true);
    });
    // Obsidian gives a key to the top scope before the page sees it, and the
    // modal's scope closes the window on Escape. While the field is open, its
    // own scope is on top; every other key still goes to the modal's scope.
    const scope = new Scope(modal.scope);
    scope.register([], "Escape", (event) => {
      if (event.isComposing) return;
      void commit(false);
      return false;
    });
    const release = (): void => {
      modal.modalEl.removeEventListener("pointerdown", clickAway, true);
      modal.app.keymap?.popScope(scope);
    };
    modal.modalEl.addEventListener("pointerdown", clickAway, true);
    modal.app.keymap?.pushScope(scope);
    input.focus();
    input.select();
    return release;
  }

  const icon = (name: string) => (button: HTMLElement): void => setIcon(button, name);
</script>

<div class={["agentic-chat-session-row", { "is-active": row.active, "is-unreadable": !loadable }]}>
  <!-- The tab stop and the button role come together. -->
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div
    class="agentic-chat-session-main"
    role={loadable ? "button" : undefined}
    tabindex={loadable ? 0 : undefined}
    onclick={loadable ? () => load(row.session) : undefined}
    onkeydown={loadable ? loadOnKey : undefined}
  >
    <div class="agentic-chat-session-title">
      {#if draft === null}
        {row.title}
      {:else}
        <input class="agentic-chat-session-rename-input" type="text" value={draft} {@attach renameField} />
      {/if}
    </div>
    <div class="agentic-chat-session-meta">{row.meta}</div>
  </div>
  {#if loadable}
    <!-- No focus on mouse down: the field takes it on click. -->
    <button
      class="agentic-chat-session-rename clickable-icon"
      type="button"
      aria-label="Rename"
      onmousedown={(event) => event.preventDefault()}
      onclick={beginRename}
      {@attach icon("pencil")}
    ></button>
  {/if}
  <button
    class="agentic-chat-session-delete clickable-icon"
    type="button"
    aria-label="Delete"
    onclick={() => void remove(row.session, row.title)}
    {@attach icon("trash-2")}
  ></button>
</div>
