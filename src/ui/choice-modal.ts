import { type App, SuggestModal } from "obsidian";

export interface Choice<T> {
  title: string;
  detail: string;
  /** Short marks after the title, such as "default". */
  badges?: string[];
  value: T;
}

/** A short list to pick one item from, in the given order. */
export class ChoiceModal<T> extends SuggestModal<Choice<T>> {
  constructor(
    app: App,
    placeholder: string,
    private readonly choices: readonly Choice<T>[],
    private readonly onChoose: (value: T) => void,
  ) {
    super(app);
    this.setPlaceholder(placeholder);
  }

  getSuggestions(query: string): Choice<T>[] {
    const needle = query.trim().toLowerCase();
    return this.choices.filter((choice) => `${choice.title}\n${choice.detail}`.toLowerCase().includes(needle));
  }

  renderSuggestion(choice: Choice<T>, el: HTMLElement): void {
    el.addClass("mod-complex");
    const content = el.createDiv({ cls: "suggestion-content" });
    content.createDiv({ cls: "suggestion-title", text: choice.title });
    content.createDiv({ cls: "suggestion-note", text: choice.detail });
    if (!choice.badges?.length) return;
    const aux = el.createDiv({ cls: "suggestion-aux" });
    for (const badge of choice.badges) aux.createSpan({ cls: "suggestion-flair", text: badge });
  }

  onChooseSuggestion(choice: Choice<T>): void {
    this.onChoose(choice.value);
  }
}
