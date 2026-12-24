<script lang="ts">
  import type { Modal } from "obsidian";
  import { flushSync, untrack } from "svelte";
  import type { SessionInfo } from "../session/session-manager";
  import { confirmWithModal } from "./confirm-modal";
  import { showErrorNotice } from "./notifications";
  import SessionListRow from "./session-list-row.svelte";
  import { applySessionRename, emptySessionMessage, removeSessionByPath, restoreSessionAt, sessionRows } from "./session-list-state";

  interface Props {
    modal: Modal;
    sessions: SessionInfo[];
    /** Reports the list after a delete or a rename. */
    changed: (sessions: SessionInfo[]) => void;
    activePath: string | null;
    load: (session: SessionInfo) => void;
    deleteSession: (session: SessionInfo) => Promise<void>;
    renameSession: (session: SessionInfo, name: string) => Promise<void>;
  }

  /** How long after the last keystroke the search re-filters the list. */
  const SEARCH_DEBOUNCE_MS = 150;

  let { modal, sessions, changed, activePath, load, deleteSession, renameSession }: Props = $props();
  let query = $state("");
  const rows = $derived(sessionRows(sessions, query, activePath));

  // Only offer search once there's enough to scroll through; a delete does not take it away.
  const searchable = untrack(() => sessions.length > 1);
  /** True while a delete confirm is open: a second tap must not stack another one. */
  let confirmingDelete = false;

  /** Every change to the list goes through here; the caller's array stays as it is. */
  function update(next: SessionInfo[]): void {
    sessions = next;
    changed(next);
  }

  function searchField(input: HTMLInputElement): () => void {
    let timer: number | undefined;
    // A direct listener: Svelte's own `oninput` only sees events that bubble.
    input.addEventListener("input", () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => flushSync(() => (query = input.value)), SEARCH_DEBOUNCE_MS);
    });
    input.focus();
    return () => window.clearTimeout(timer);
  }

  async function confirmDelete(session: SessionInfo, title: string): Promise<void> {
    if (confirmingDelete) return;
    confirmingDelete = true;
    let confirmed: boolean;
    try {
      confirmed = await confirmWithModal(modal.app, {
        title: "Delete conversation?",
        message: `"${title}" moves to the vault trash. If the trash fails, it is deleted for good.`,
        confirmText: "Delete",
        destructive: true,
      });
    } finally {
      confirmingDelete = false;
    }
    const index = sessions.findIndex((entry) => entry.path === session.path);
    if (!confirmed || index < 0) return;
    // Optimistically drop the row first: keeps the list responsive.
    update(removeSessionByPath(sessions, session.path));
    try {
      await deleteSession(session);
    } catch (error) {
      console.error("Agentic chat: failed to delete session", error);
      // The optimistic removal was wrong — the session still exists. Put the
      // row back so the list matches reality and tell the user it failed.
      update(restoreSessionAt(sessions, session, index));
      showErrorNotice("Failed to delete conversation.");
    }
  }

  async function rename(session: SessionInfo, name: string): Promise<void> {
    try {
      await renameSession(session, name);
      // Only update the in-memory name once the rename actually persisted.
      Object.assign(session, applySessionRename(session, name));
      update([...sessions]);
    } catch (error) {
      console.error("Agentic chat: failed to rename session", error);
      showErrorNotice("Failed to rename conversation.");
    }
  }

  /** Up and Down move focus between the loadable rows. */
  function moveRowFocus(event: KeyboardEvent & { currentTarget: HTMLElement }): void {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const mains = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(".agentic-chat-session-main[role='button']"));
    const index = mains.indexOf(event.target as HTMLElement);
    if (index === -1) return;
    const next = mains[index + (event.key === "ArrowDown" ? 1 : -1)];
    if (!next) return;
    event.preventDefault();
    next.focus();
  }
</script>

{#if searchable}
  <input class="agentic-chat-session-search" type="search" placeholder="Search conversations…" {@attach searchField} />
{/if}
<!-- The rows take the focus; this only moves it. -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="agentic-chat-session-rows" onkeydown={moveRowFocus}>
  {#each rows as row (row.session.path)}
    <SessionListRow {row} {modal} {load} {rename} remove={confirmDelete} />
  {:else}
    <p class="agentic-chat-session-empty">{emptySessionMessage(sessions.length)}</p>
  {/each}
</div>
