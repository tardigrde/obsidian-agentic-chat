import { App, SuggestModal } from "obsidian";
import { formatContextWindow } from "../llm/models";
import { deprecated } from "../deprecations";

export interface BrowsableModel {
  id: string;
  name: string;
  contextLength: number | null;
}

/**
 * Picker over provider models. Uses a plain
 * substring filter so results stay in the alphabetical order they arrive in —
 * a FuzzySuggestModal would reorder matches by fuzzy score.
 */
export class ModelSuggestModal extends SuggestModal<BrowsableModel> {
  constructor(
    app: App,
    private readonly models: BrowsableModel[],
    private readonly onChoose: (model: BrowsableModel) => void,
    label = "model",
  ) {
    super(app);
    this.setPlaceholder(`Pick a ${label}…`);
    this.setInstructions([{ command: "↵", purpose: "switch model" }]);
  }

  getSuggestions(query: string): BrowsableModel[] {
    const needle = query.trim().toLowerCase();
    if (!needle) return this.models;
    return this.models.filter(
      (model) =>
        model.id.toLowerCase().includes(needle) || (model.name?.toLowerCase().includes(needle) ?? false),
    );
  }

  renderSuggestion(model: BrowsableModel, el: HTMLElement): void {
    el.setText(itemText(model));
  }

  onChooseSuggestion(model: BrowsableModel, evt: MouseEvent | KeyboardEvent): void {
    // The one-shot "next prompt only" shortcut was removed; Shift now switches
    // the saved model like a plain pick, and /doctor records the old habit.
    if (evt.shiftKey) deprecated("model-next-only-removed");
    this.onChoose(model);
  }
}

function itemText(model: BrowsableModel): string {
  const context = formatContextWindow(model.contextLength);
  const suffix = context ? ` · ${context} ctx` : "";
  // The filter also matches the friendly name, so surface it when it differs.
  const label = model.name && model.name !== model.id ? `${model.name} (${model.id})` : model.id;
  return `${label}${suffix}`;
}
