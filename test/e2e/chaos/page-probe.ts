import type { ChatState, UiElement } from "../../../scripts/chaos/explorer-core";
import type { ChatParts, ChatSnapshot, PageFacts } from "../../../scripts/chaos/oracles";

/**
 * What the chaos driver reads from one Obsidian window. The functions run in
 * the renderer through `browser.execute`, so each must be self-contained. They
 * collect; `scripts/chaos/oracles.ts` judges.
 */

export type RawWindow = {
  title: string;
  modalTitles: string[];
  settingsTab?: string;
  notices: string[];
  elements: Array<Omit<UiElement, "window">>;
  hidden: number;
  errors: string[];
  chat?: ChatState;
  mcpRows: string[];
  settingsNotes: string[];
  stats: Record<string, number>;
  /** Notices and status texts that came and went since the last view. */
  seen: string[];
  /** The control that has the keyboard focus. */
  focus?: string;
};

/** Page state that lives between two views. Refs stay on a control as long as its node lives, so a follow-up step can use them. */
type ChaosPage = Window & {
  __CHAOS_ERRORS__?: string[];
  __CHAOS_HOOKED__?: boolean;
  __CHAOS_SEEN__?: string[];
  __CHAOS_LONG__?: number;
  __CHAOS_REFS__?: WeakMap<Element, string>;
  __CHAOS_NEXT__?: number;
};

/**
 * Collect visible interactive elements in the current window and tag each one
 * with `data-chaos-ref`. Runs in the renderer, so it must be self-contained.
 */
export function collectWindow(windowNumber: number, limit: number): RawWindow {
  const target = window as ChaosPage;
  if (!target.__CHAOS_HOOKED__) {
    target.__CHAOS_HOOKED__ = true;
    target.__CHAOS_ERRORS__ = [];
    target.__CHAOS_SEEN__ = [];
    target.__CHAOS_LONG__ = 0;
    const seen = (text: string | null | undefined): void => {
      // A seconds counter would make every sample new.
      const line = (text ?? "").replace(/\s+/g, " ").replace(/\d+\s*s\b/g, "Ns").trim().slice(0, 160);
      const list = target.__CHAOS_SEEN__ ?? [];
      if (line && !list.includes(line) && list.length < 30) list.push(line);
      target.__CHAOS_SEEN__ = list;
    };
    new MutationObserver((records) => {
      for (const record of records) {
        const at = record.target instanceof Element ? record.target : record.target.parentElement;
        const status = at?.closest('[data-ac="status"]');
        if (status) seen(status.textContent);
        for (const node of Array.from(record.addedNodes)) {
          if (node instanceof HTMLElement && node.closest(".notice")) seen(node.closest(".notice")?.textContent);
          else if (node instanceof HTMLElement) for (const notice of Array.from(node.querySelectorAll(".notice"))) seen(notice.textContent);
        }
      }
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
    try {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) target.__CHAOS_LONG__ = Math.max(target.__CHAOS_LONG__ ?? 0, entry.duration);
      }).observe({ entryTypes: ["longtask"] });
    } catch {
      // No long-task entries in this window.
    }
    const push = (text: string): void => {
      const list = target.__CHAOS_ERRORS__ ?? [];
      if (list.length < 200) list.push(text.slice(0, 500));
      target.__CHAOS_ERRORS__ = list;
    };
    const original = console.error.bind(console);
    console.error = (...args: unknown[]) => {
      push(`console.error: ${args.map((arg) => (arg instanceof Error ? arg.stack ?? arg.message : String(arg))).join(" ")}`);
      original(...args);
    };
    window.addEventListener("error", (event) => push(`uncaught: ${event.message} @ ${event.filename}:${event.lineno}`));
    window.addEventListener("unhandledrejection", (event) => {
      const reason = event.reason as unknown;
      push(`unhandled rejection: ${reason instanceof Error ? reason.stack ?? reason.message : String(reason)}`);
    });
  }
  const errors = target.__CHAOS_ERRORS__ ?? [];
  target.__CHAOS_ERRORS__ = [];

  const refs = (target.__CHAOS_REFS__ ??= new WeakMap());
  const refOf = (element: Element): string => {
    let known = refs.get(element);
    if (!known) {
      target.__CHAOS_NEXT__ = (target.__CHAOS_NEXT__ ?? 0) + 1;
      known = `w${windowNumber}e${target.__CHAOS_NEXT__}`;
      refs.set(element, known);
    }
    return known;
  };
  // Only this view's controls carry a ref: a copied or hidden node must not answer for one.
  for (const element of Array.from(document.querySelectorAll("[data-chaos-ref]"))) element.removeAttribute("data-chaos-ref");

  const selector = [
    "button",
    "a[href]",
    "input:not([type=hidden])",
    "textarea",
    "select",
    "summary",
    "[role=button]",
    "[role=tab]",
    "[role=menuitem]",
    "[role=checkbox]",
    "[role=switch]",
    "[role=option]",
    "[contenteditable=true]",
    ".clickable-icon",
    ".checkbox-container",
    ".vertical-tab-nav-item",
    ".menu-item",
    ".suggestion-item",
    ".agentic-chat-autocomplete-item",
    ".setting-item.mod-navigable",
    ".setting-page-back-button",
    ".nav-file-title",
    ".nav-folder-title",
    ".workspace-tab-header",
    ".dropdown",
  ].join(",");

  const regionOf = (element: Element): string => {
    if (element.closest(".vertical-tab-content-container, .vertical-tab-content")) return "settings";
    if (element.closest(".vertical-tab-header")) return "settings-nav";
    if (element.closest(".modal-container, .modal")) return "modal";
    if (element.closest(".menu")) return "menu";
    if (element.closest(".suggestion-container, .prompt, .agentic-chat-autocomplete")) return "suggest";
    if (element.closest('[data-ac="view"]')) return "chat";
    if (element.closest(".vertical-tab-content-container, .vertical-tab-content")) return "settings";
    if (element.closest(".vertical-tab-header")) return "settings-nav";
    if (element.closest(".cm-editor, .markdown-source-view, .markdown-reading-view")) return "editor";
    if (element.closest(".workspace-tab-header-container")) return "tabs";
    if (element.closest(".nav-files-container, .workspace-leaf-content[data-type=file-explorer]")) return "files";
    if (element.closest(".workspace-ribbon, .side-dock-ribbon")) return "ribbon";
    return "other";
  };
  const order = ["modal", "menu", "suggest", "settings", "settings-nav", "chat", "editor", "tabs", "files", "ribbon", "other"];

  const visible = (element: HTMLElement): boolean => {
    const rect = element.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return false;
    if (rect.bottom < 0 || rect.top > window.innerHeight || rect.right < 0 || rect.left > window.innerWidth) return false;
    // A closed <details> keeps boxes for its content, so the box alone is not enough.
    if (!element.checkVisibility()) return false;
    const style = window.getComputedStyle(element);
    return style.visibility !== "hidden" && Number(style.opacity) > 0.05;
  };
  const flat = (text: string | null | undefined): string => (text ?? "").replace(/\s+/g, " ").trim();

  // Fallback: plugin and overlay elements that only show a pointer cursor are
  // clickable too (custom rows, chips, cards). Limit the scan to those roots.
  const pointerRoots =
    '[data-ac="view"] *, .modal-container *, .menu *, .agentic-chat-autocomplete *, .vertical-tab-content *';
  const explicit = new Set(Array.from(document.querySelectorAll<HTMLElement>(selector)));
  for (const element of Array.from(document.querySelectorAll<HTMLElement>(pointerRoots))) {
    if (explicit.has(element) || element.closest(selector)) continue;
    if (window.getComputedStyle(element).cursor !== "pointer") continue;
    const parent = element.parentElement;
    if (parent && window.getComputedStyle(parent).cursor === "pointer") continue;
    explicit.add(element);
  }
  const stats: Record<string, number> = { matched: explicit.size, invisible: 0, unlabeled: 0, nested: 0 };
  const candidates = Array.from(explicit).filter((element) => {
    const ok = visible(element);
    if (!ok) stats.invisible += 1;
    return ok;
  });
  // Behind an open dialog a control is on the screen, but nobody can click it.
  const dialogs = Array.from(document.querySelectorAll<HTMLElement>(".modal-container")).filter((dialog) => dialog.getClientRects().length > 0);
  const behind = (element: HTMLElement): boolean => {
    if (dialogs.length === 0) return false;
    const box = element.getBoundingClientRect();
    const cover = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)?.closest(".modal-container");
    return cover !== null && cover !== undefined && !cover.contains(element);
  };
  const chosen = new Set<HTMLElement>();
  const items: Array<Omit<UiElement, "window" | "ref"> & { node: HTMLElement }> = [];
  for (const element of candidates) {
    // Skip a node nested in an already chosen clickable with no own label.
    const parent = element.parentElement?.closest<HTMLElement>(selector);
    const tag = element.tagName.toLowerCase();
    const input = element as HTMLInputElement;
    let role = element.getAttribute("role") ?? tag;
    if (tag === "input") role = `input:${input.type || "text"}`;
    if (element.classList.contains("checkbox-container")) role = "toggle";
    if (element.isContentEditable && tag !== "input" && tag !== "textarea") role = "editor";
    if (element.classList.contains("dropdown") || tag === "select") role = "dropdown";
    if (element.classList.contains("mod-navigable")) role = "nav-row";
    const settingName = flat(element.closest(".setting-item")?.querySelector(".setting-item-name")?.textContent);
    let label =
      (role === "nav-row" ? settingName : "") ||
      flat(element.getAttribute("aria-label")) ||
      (tag === "input" || tag === "textarea" ? flat(input.placeholder) || flat(input.name) : "") ||
      flat(element.innerText).slice(0, 90) ||
      flat(element.getAttribute("title")) ||
      flat(element.className.toString().split(" ").find((name) => name.startsWith("agentic-chat-")) ?? "");
    if (settingName && (role === "toggle" || role === "dropdown" || role.startsWith("input") || role === "textarea" || role === "button")) {
      label = label && label !== settingName ? `${settingName}: ${label}` : settingName;
    }
    if (!label) {
      // An icon button without a name is a control too: a user sees the icon (#778).
      stats.unlabeled += 1;
      const icon = element.querySelector("svg")?.getAttribute("class")?.split(" ").find((name) => name.startsWith("lucide-") || name.length > 5);
      if (!icon && !["button", "input:checkbox", "toggle"].includes(role)) continue;
      label = `(no name${icon ? `, icon ${icon}` : ""})`;
    }
    if (parent && chosen.has(parent) && flat(parent.innerText).includes(label)) {
      stats.nested += 1;
      continue;
    }
    chosen.add(element);
    let value: string | undefined;
    if (tag === "input" || tag === "textarea" || tag === "select") value = flat((element as HTMLInputElement).value).slice(0, 80);
    else if (role === "editor") value = flat(element.innerText).slice(0, 80);
    const options =
      tag === "select"
        ? Array.from((element as HTMLSelectElement).options)
            .slice(0, 60)
            .map((option) => `${flat(option.text).slice(0, 40)}${option.disabled ? " (disabled)" : ""}`)
        : undefined;
    const checked =
      role === "toggle"
        ? element.classList.contains("is-enabled")
        : tag === "input" && (input.type === "checkbox" || input.type === "radio")
          ? input.checked
          : element.hasAttribute("aria-checked")
            ? element.getAttribute("aria-checked") === "true"
            : undefined;
    const hint =
      settingName && element.closest(".vertical-tab-content")
        ? flat(element.closest(".setting-item")?.querySelector(".setting-item-description")?.textContent).slice(0, 110)
        : "";
    items.push({
      node: element,
      hint: hint || undefined,
      region: regionOf(element) as UiElement["region"],
      role,
      label,
      value: value || undefined,
      options,
      checked,
      disabled: (element as HTMLButtonElement).disabled === true || element.getAttribute("aria-disabled") === "true",
      behind: behind(element) || undefined,
    });
  }
  items.sort((a, b) => order.indexOf(a.region) - order.indexOf(b.region));
  const kept = items.slice(0, limit);
  const elements = kept.map((item) => {
    const ref = refOf(item.node);
    item.node.setAttribute("data-chaos-ref", ref);
    const { node, ...rest } = item;
    void node;
    return { ref, ...rest };
  });

  const turnRuns = (chatView: HTMLElement): boolean =>
    chatView.classList.contains("is-turn-running") || ["stop", "queue", "update"].includes(chatView.querySelector('[data-ac="send"]')?.getAttribute("data-ac-state") ?? "");
  let chat: ChatState | undefined;
  const view = document.querySelector<HTMLElement>('[data-ac="view"]');
  if (view) {
    const messagesEl = view.querySelector<HTMLElement>('[data-ac="messages"]');
    const messages = Array.from(view.querySelectorAll<HTMLElement>('[data-ac="user-message"], [data-ac="assistant-message"], [data-ac="info"], [data-ac="error"], [data-ac="ask-user"]'))
      .slice(-12)
      .map((element) => ({
        role: (element.classList.contains("agentic-chat-user")
          ? "user"
          : element.classList.contains("agentic-chat-assistant")
            ? "assistant"
            : "info") as "user" | "assistant" | "info",
        text: flat(element.innerText).slice(0, 600),
      }));
    chat = {
      open: true,
      // Stop hides while the user has a draft; the send button's state then says "queue" or "update".
      running: turnRuns(view),
      key: `${flat(view.querySelector('[role="tab"][aria-selected="true"]')?.textContent)}|${flat(view.querySelector('[data-ac="user-message"]')?.textContent).slice(0, 60)}`,
      mode: flat(view.querySelector('[data-ac="mode-toggle"]')?.getAttribute("aria-label")).replace("Permission mode: ", "") || undefined,
      allowedCards: view.querySelectorAll('[data-ac-approval="allowed"], [data-ac-approval="always"]').length,
      composer: flat(view.querySelector<HTMLTextAreaElement>('[data-ac="composer-input"]')?.value).slice(0, 200),
      errorPanels: view.querySelectorAll('[data-ac="error"], [data-ac="turn-error"]').length,
      approvalOpen: Boolean(document.querySelector('[data-ac="approval"]:not(.is-resolved)')),
      questionOpen: Boolean(document.querySelector('[data-ac="ask-submit"]:not([disabled])')),
      overflowX: Boolean(messagesEl && messagesEl.scrollWidth > messagesEl.clientWidth + 2),
      lastMessages: messages,
      messageCount: Array.from(view.querySelectorAll<HTMLElement>('[data-ac="user-message"], [data-ac="assistant-message"]')).filter((element) => element.getClientRects().length > 0).length,
      status: flat(view.querySelector<HTMLElement>('[data-ac="status"]')?.innerText),
      rows: Array.from(view.querySelectorAll<HTMLElement>('[data-ac="activity"], [data-ac="step"], [data-ac="subagent-event"], .agentic-chat-chip'))
        .map((row) => flat(row.innerText).slice(0, 160))
        .filter(Boolean)
        .slice(-20),
    };
  }

  const visibleNow = [
    flat(view?.querySelector<HTMLElement>('[data-ac="status"]')?.textContent),
    ...Array.from(document.querySelectorAll<HTMLElement>(".notice")).map((el) => flat(el.textContent)),
  ].map((text) => text.replace(/\d+\s*s\b/g, "Ns").slice(0, 160));
  const seenTexts = (target.__CHAOS_SEEN__ ?? []).filter((text) => !visibleNow.includes(text));
  target.__CHAOS_SEEN__ = [];
  const active = document.activeElement;
  const focused = active && active !== document.body ? active : undefined;

  return {
    title: document.title,
    seen: seenTexts,
    focus: focused
      ? `${focused.getAttribute("data-chaos-ref") ?? focused.tagName.toLowerCase()} "${(flat(focused.getAttribute("aria-label")) || flat((focused as HTMLInputElement).placeholder) || flat(focused.textContent)).slice(0, 60)}"`
      : undefined,
    modalTitles: Array.from(document.querySelectorAll<HTMLElement>(".modal-title")).map((el) => flat(el.innerText)).filter(Boolean),
    settingsTab: flat(document.querySelector<HTMLElement>(".vertical-tab-nav-item.is-active")?.innerText) || undefined,
    notices: Array.from(document.querySelectorAll<HTMLElement>(".notice")).map((el) => flat(el.innerText)).filter(Boolean),
    elements,
    hidden: Math.max(0, items.length - kept.length),
    errors,
    chat,
    mcpRows: Array.from(document.querySelectorAll<HTMLElement>(".agentic-chat-mcp-server-header"))
      .map((el) => flat(el.innerText))
      .filter(Boolean)
      .slice(0, 20),
    settingsNotes: Array.from(document.querySelectorAll<HTMLElement>(".agentic-chat-settings-note"))
      .map((el) => flat(el.innerText))
      .filter(Boolean)
      .slice(0, 20),
    stats: { ...stats, settingItems: document.querySelectorAll(".setting-item").length },
  };
}

/** The raw facts for the oracles, for the plugin's own UI. Call it after `collectWindow`: it reads the refs. */
export function collectFacts(): PageFacts {
  const target = window as ChaosPage;
  const flat = (text: string | null | undefined): string => (text ?? "").replace(/\s+/g, " ").trim();
  const shown = (element: Element): boolean => element.getClientRects().length > 0 && element.checkVisibility({ visibilityProperty: true });
  const ourSettings = Array.from(document.querySelectorAll(".modal-title")).some((title) => flat(title.textContent).includes("Agentic Chat"));
  const ours = (element: Element): boolean =>
    Boolean(element.closest('[data-ac="view"], [class*="agentic-chat"]')) || (ourSettings && Boolean(element.closest(".vertical-tab-content")));
  const view = document.querySelector<HTMLElement>('[data-ac="view"]');

  const cards = Array.from(document.querySelectorAll('[data-ac="approval"]:not(.is-resolved)'));
  const asks = /waiting for your approval/i.test(view?.querySelector('[data-ac="status"]')?.textContent ?? "");
  const hiddenApproval = view !== null && shown(view) && (asks || cards.length > 0) && !cards.some(shown);

  // A note, a prompt, or an answer may hold these words; the plugin's own labels may not.
  const content = '[data-ac="user-message"], [data-ac="assistant-text"], [data-ac="approval"], [data-ac="step"], [data-ac="thought"], [data-ac="activity-body"], textarea, pre, code, .agentic-chat-text';
  const badText: string[] = [];
  const roots = Array.from(document.querySelectorAll('[data-ac="view"], .modal, .menu, .notice')).filter((root) => ours(root) || root.querySelector('[class*="agentic-chat"]') || ourSettings);
  for (const root of roots) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (!/\bundefined\b|\[object \w+\]|\bNaN\b|Invalid Date/.test(node.nodeValue ?? "") || !parent || parent.closest(content) || !shown(parent)) continue;
      badText.push(flat(parent.textContent).slice(0, 120));
    }
  }

  const overlay = Array.from(document.querySelectorAll(".modal-container, .menu, .suggestion-container, .agentic-chat-autocomplete")).filter(shown).at(-1);
  const name = (element: Element): string =>
    flat(element.getAttribute("aria-label")) || flat(element.getAttribute("title")) || flat((element as HTMLElement).innerText) || flat((element as HTMLInputElement).placeholder);
  const where = (element: Element): string => `"${name(element).slice(0, 50) || "(no name)"}" <${element.tagName.toLowerCase()} class="${(element.getAttribute("class") ?? "").slice(0, 60)}">`;
  // Obsidian's own sidebars can push the whole chat pane past a narrow window; that is not the plugin's layout.
  const paneFits = !view || view.getBoundingClientRect().right <= window.innerWidth + 1;
  const unlabeled: string[] = [];
  const cutOff: string[] = [];
  const covered: string[] = [];
  for (const element of Array.from(document.querySelectorAll<HTMLElement>("[data-chaos-ref]"))) {
    if (!ours(element)) continue;
    // Obsidian adds its own copy button, without a name, to every code block it renders.
    if (element.matches("button:not(.copy-code-button), [role=button], .clickable-icon") && !name(element) && !element.getAttribute("aria-labelledby")) unlabeled.push(where(element));
    const rect = element.getBoundingClientRect();
    const byWindow = paneFits || !view?.contains(element);
    let left = byWindow ? Math.max(rect.left, 0) : rect.left;
    let right = byWindow ? Math.min(rect.right, window.innerWidth) : rect.right;
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    let centerShows = x >= 0 && x <= window.innerWidth && y >= 0 && y <= window.innerHeight;
    let scrolls = false;
    let moreBelow = false;
    for (let box = element.parentElement; box; box = box.parentElement) {
      const style = getComputedStyle(box);
      if (style.overflowX === "visible" && style.overflowY === "visible") continue;
      const edge = box.getBoundingClientRect();
      if (x < edge.left || x > edge.right || y < edge.top || y > edge.bottom) centerShows = false;
      if (/auto|scroll/.test(style.overflowX) && box.scrollWidth > box.clientWidth + 1) scrolls = true;
      if (/auto|scroll/.test(style.overflowY) && box.scrollHeight - box.scrollTop - box.clientHeight > 1) moreBelow = true;
      if (!scrolls && style.overflowX !== "visible" && (byWindow || view?.contains(box))) {
        left = Math.max(left, edge.left);
        right = Math.min(right, edge.right);
      }
    }
    // The tab strip clips on purpose: its menu lists every tab.
    if (!scrolls && rect.width > 0 && (right - left) / rect.width < 0.5 && !element.closest(".agentic-chat-tabs")) cutOff.push(where(element));
    if (!centerShows || (element as HTMLButtonElement).disabled || (overlay && !overlay.contains(element))) continue;
    const hit = document.elementFromPoint(x, y);
    // An open menu covers on purpose, and a sticky title bar covers what is scrolled under it.
    if (!hit || hit === element || element.contains(hit) || hit.contains(element) || hit.closest(".notice, .tooltip, label, .menu, .agentic-chat-tab-menu, .suggestion-container, .setting-page-titlebar")) continue;
    // The composer floats over the end of the chat: what is under it scrolls clear, unless the list is at its end.
    if (moreBelow && hit.closest(".agentic-chat-composer")) continue;
    covered.push(`${where(element)} is under <${hit.tagName.toLowerCase()} class="${(hit.getAttribute("class") ?? "").slice(0, 60)}">`);
  }

  // The send button says it too: a check that reads only the class cannot see a fault in the class.
  const busy =
    view?.classList.contains("is-turn-running") === true ||
    ["stop", "queue", "update"].includes(view?.querySelector('[data-ac="send"]')?.getAttribute("data-ac-state") ?? "") ||
    Array.from(document.querySelectorAll('[data-ac="subagent-stop"]')).some(shown);
  // Asked of the plugin itself: the screen alone cannot say that a turn is in flight.
  type Service = { isTurnInFlight?: () => boolean };
  const open = (target as unknown as { app?: { workspace: { getLeavesOfType: (type: string) => Array<{ view: { service?: Service } }> } } }).app?.workspace.getLeavesOfType("agentic-chat-chat-view")[0]?.view;
  const stop = view?.querySelector('[data-ac="stop"]');
  // With text in the box, Queue or Update takes Stop's place by design (Escape still stops).
  const queueing = ["queue", "update"].includes(view?.querySelector('[data-ac="send"]')?.getAttribute("data-ac-state") ?? "");
  const noStop = Boolean(view && shown(view) && open?.service?.isTurnInFlight?.()) && !(stop && shown(stop)) && !queueing;
  const orphanRows = busy
    ? []
    : Array.from(view?.querySelectorAll<HTMLElement>('[data-ac="step"][data-ac-state="running"]') ?? [])
        .filter(shown)
        .map((row) => flat(row.innerText).slice(0, 80));

  const longTaskMs = target.__CHAOS_LONG__ ?? 0;
  target.__CHAOS_LONG__ = 0;
  return { hiddenApproval, badText: badText.slice(0, 5), unlabeled: unlabeled.slice(0, 5), cutOff: cutOff.slice(0, 5), covered: covered.slice(0, 5), orphanRows: orphanRows.slice(0, 3), noStop, longTaskMs };
}

/** A modal or menu can open late; read the window only when the DOM is quiet (H6). */
export function untilQuiet(quietMs: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const done = (): void => {
      observer.disconnect();
      window.clearTimeout(quiet);
      window.clearTimeout(cap);
      resolve(true);
    };
    let quiet = window.setTimeout(done, quietMs);
    const cap = window.setTimeout(done, 800); // a streaming answer never gets quiet
    const observer = new MutationObserver(() => {
      window.clearTimeout(quiet);
      quiet = window.setTimeout(done, quietMs);
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });
}

/** The last messages of the open chat, to compare before and after a reload. */
export function chatSnapshot(): Omit<ChatSnapshot, "tabs"> {
  const flat = (text: string | null | undefined): string => (text ?? "").replace(/\s+/g, " ").trim();
  const view = document.querySelector<HTMLElement>('[data-ac="view"]');
  const texts = (selector: string): string[] =>
    Array.from(view?.querySelectorAll(selector) ?? [])
      .map((element) => flat(element.textContent))
      .filter(Boolean);
  return {
    user: texts('[data-ac="user-message"]'),
    assistant: texts('[data-ac="assistant-text"]'),
    // The same test as the step checks and the driver: a turn with a queued message still runs.
    running:
      view?.classList.contains("is-turn-running") === true || ["stop", "queue", "update"].includes(view?.querySelector('[data-ac="send"]')?.getAttribute("data-ac-state") ?? ""),
  };
}

/** The transcript by kind, to compare it with itself after a redraw. */
export function chatParts(): ChatParts {
  const flat = (text: string | null | undefined): string => (text ?? "").replace(/\s+/g, " ").trim();
  const view = document.querySelector<HTMLElement>('[data-ac="view"]');
  const texts = (selector: string): string[] =>
    Array.from(view?.querySelectorAll(selector) ?? [])
      // An answer that still streams is not the same text a moment later.
      .filter((element) => !element.classList?.contains("is-streaming"))
      .map((element) => flat(element.textContent))
      .filter(Boolean);
  const clock = view?.querySelector('[data-ac="activity"].is-running .agentic-chat-activity-time')?.textContent ?? "";
  const [, minutes, seconds] = /^(?:(\d+)m )?(\d+)s$/.exec(clock.trim()) ?? [];
  return {
    ...(seconds === undefined ? {} : { waited: Number(minutes ?? 0) * 60 + Number(seconds) }),
    user: texts('[data-ac="user-message"]'),
    assistant: texts('[data-ac="assistant-text"]'),
    // Without the step's time: a chat drawn from its history has none. A step or a child
    // that still runs writes into its row between two looks, so that row is left out.
    steps: Array.from(view?.querySelectorAll('[data-ac="step"]') ?? []).filter((row) => !row.classList.contains("is-child-running") && row.getAttribute?.("data-ac-state") !== "running").map((row) => {
      const copy = row.cloneNode(true) as Element;
      copy.querySelectorAll(".agentic-chat-step-time").forEach((time) => time.remove());
      return flat(copy.textContent);
    }).filter(Boolean),
    // Which line comes after which. A live answer and its row must keep their places.
    order: Array.from(view?.querySelectorAll('[data-ac="user-message"], [data-ac="assistant-text"], [data-ac="step"]') ?? [])
      .filter((element) => !element.classList.contains("is-streaming") && !element.classList.contains("is-child-running") && element.getAttribute("data-ac-state") !== "running")
      .map((element) => {
        const copy = element.cloneNode(true) as Element;
        copy.querySelectorAll(".agentic-chat-step-time").forEach((time) => time.remove());
        return flat(copy.textContent);
      })
      .filter((line) => line && !line.startsWith("/")),
    running:
      view?.classList.contains("is-turn-running") === true || ["stop", "queue", "update"].includes(view?.querySelector('[data-ac="send"]')?.getAttribute("data-ac-state") ?? ""),
    // A running or waiting line, a card that asks: something that says the turn is alive.
    waiting: Boolean(view?.querySelector('[data-ac="activity"].is-running, [data-ac="activity"].is-needs-you, [data-ac="approval"]:not(.is-resolved), .agentic-chat-ask-user')),
  };
}

/** Everything the chat view holds, hidden parts too, and the composer draft. */
export function chatText(): string {
  const view = document.querySelector<HTMLElement>('[data-ac="view"]');
  return `${view?.textContent ?? ""} ${view?.querySelector<HTMLTextAreaElement>('[data-ac="composer-input"]')?.value ?? ""}`;
}
