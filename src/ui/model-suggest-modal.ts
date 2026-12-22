import { App, SuggestModal } from "obsidian";
import { formatContextWindow } from "../llm/models";
import { deprecated } from "../deprecations";

const SWITCH_LABEL = "Switch profile…";

export interface BrowsableModel {
  id: string;
  name: string;
  contextLength: number | null;
}

/** The first row of a chat's model list: leave this profile for another one (#673). */
export interface ProfileSwitchRow {
  /** The profile the chat uses now. */
  currentProfile: string;
  open: () => void;
}

/**
 * Picker over provider models. Uses a plain
 * substring filter so results stay in the alphabetical order they arrive in —
 * a FuzzySuggestModal would reorder matches by fuzzy score.
 */
export class ModelSuggestModal extends SuggestModal<BrowsableModel | ProfileSwitchRow> {
  constructor(
    app: App,
    private readonly models: BrowsableModel[],
    private readonly onChoose: (model: BrowsableModel) => void,
    label = "model",
    private readonly profileSwitch?: ProfileSwitchRow,
  ) {
    super(app);
    this.setPlaceholder(`Pick a ${label}…`);
    this.setInstructions([{ command: "↵", purpose: "switch model" }]);
  }

  getSuggestions(query: string): Array<BrowsableModel | ProfileSwitchRow> {
    const needle = query.trim().toLowerCase();
    const switchRow = this.profileSwitch && SWITCH_LABEL.toLowerCase().includes(needle) ? [this.profileSwitch] : [];
    const matches = this.models.filter(
      (model) =>
        model.id.toLowerCase().includes(needle) || (model.name?.toLowerCase().includes(needle) ?? false),
    );
    // A typed search is for a model: "pro" must not put "Switch profile" above gemini-pro.
    return needle ? [...matches, ...switchRow] : [...switchRow, ...matches];
  }

  renderSuggestion(item: BrowsableModel | ProfileSwitchRow, el: HTMLElement): void {
    el.setText("open" in item ? `${SWITCH_LABEL} · now ${item.currentProfile}` : itemText(item));
  }

  onChooseSuggestion(item: BrowsableModel | ProfileSwitchRow, evt: MouseEvent | KeyboardEvent): void {
    if ("open" in item) {
      item.open();
      return;
    }
    // The one-shot "next prompt only" shortcut was removed; Shift now switches
    // the saved model like a plain pick, and /doctor records the old habit.
    if (evt.shiftKey) deprecated("model-next-only-removed");
    this.onChoose(item);
  }
}

function itemText(model: BrowsableModel): string {
  const context = formatContextWindow(model.contextLength);
  const suffix = context ? ` · ${context} ctx` : "";
  // The filter also matches the friendly name, so surface it when it differs.
  const label = model.name && model.name !== model.id ? `${model.name} (${model.id})` : model.id;
  return `${label}${suffix}`;
}
