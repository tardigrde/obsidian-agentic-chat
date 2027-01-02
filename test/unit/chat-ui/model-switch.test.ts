import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, type AgenticChatSettings } from "../../../src/settings-schema";
import type { SlashContext } from "../../../src/ui/slash/context";
import { switchModel } from "../../../src/ui/slash/model";
import { useProfile } from "../../../src/ui/slash/profile";

const mocks = vi.hoisted(() => ({
  listOpenAICompatibleModels: vi.fn(),
  listOpenRouterModels: vi.fn(),
  choices: [] as Array<{ value: string; detail: string; badges?: string[] }>,
  onChooseProfile: null as null | ((id: string) => void),
  onChoose: null as null | ((model: { id: string; name: string; contextLength: number | null }) => void),
}));

vi.mock("../../../src/llm/models", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/llm/models")>();
  return {
    ...actual,
    listOpenAICompatibleModels: mocks.listOpenAICompatibleModels,
    listOpenRouterModels: mocks.listOpenRouterModels,
  };
});

vi.mock("../../../src/ui/model-suggest-modal", () => ({
  ModelSuggestModal: class {
    constructor(_app: unknown, _models: unknown, onChoose: typeof mocks.onChoose) {
      mocks.onChoose = onChoose;
    }
    setCloseCallback(): void {}
    open(): void {}
  },
}));

vi.mock("../../../src/ui/choice-modal", () => ({
  ChoiceModal: class {
    constructor(_app: unknown, _placeholder: string, choices: typeof mocks.choices, onChoose: typeof mocks.onChooseProfile) {
      mocks.choices = choices;
      mocks.onChooseProfile = onChoose;
    }
    setCloseCallback(): void {}
    open(): void {}
  },
}));

vi.mock("../../../src/mcp/fetcher", () => ({
  createProxiedFetcher: () => async () => ({ status: 200, text: "", headers: {} }),
}));

function contextFor(
  settings: AgenticChatSettings,
  errors: string[] = [],
  cleanups: Array<() => void> = [],
  activeProfile: { current: string } = { current: settings.provider },
  infos: string[] = [],
): SlashContext & { picked: Array<{ profile: string; modelId: string }> } {
  const picked: Array<{ profile: string; modelId: string }> = [];
  return {
    service: {
      getActiveProfile: () => ({ id: activeProfile.current }),
      chatBinding: () => ({ sessionPath: "chat-a.jsonl", conversationGeneration: 1 }),
      setActiveModel: async (profile: string, modelId: string) => {
        picked.push({ profile, modelId });
        activeProfile.current = profile;
      },
    },
    plugin: { settings },
    app: {},
    register: (cleanup: () => void) => cleanups.push(cleanup),
    syncChrome: () => {},
    renderErrorMessage: (message: string) => errors.push(message),
    renderInfoMessage: (_title: string, entries: Array<[string, string]>) => infos.push(entries.map((e) => e.join(": ")).join("; ")),
    picked,
  } as unknown as SlashContext & { picked: Array<{ profile: string; modelId: string }> };
}

const model = { id: "model-a", name: "Model A", contextLength: null };

beforeEach(() => {
  mocks.listOpenAICompatibleModels.mockReset();
  mocks.listOpenRouterModels.mockReset();
  mocks.onChoose = null;
  mocks.choices = [];
});

describe("/model", () => {
  it("offers the profiles in an Ollama chat, and moves only this chat (#782, #673)", async () => {
    const settings: AgenticChatSettings = { ...DEFAULT_SETTINGS, provider: "openrouter", ollamaModel: "llama-new" };
    const infos: string[] = [];
    const ctx = contextFor(settings, [], [], { current: "ollama" }, infos);

    await switchModel(ctx);
    expect(mocks.choices.map((choice) => [choice.value, choice.detail, choice.badges])).toEqual([
      ["openrouter", expect.stringContaining("no API key"), ["default"]],
      ["ollama", "Ollama · llama-new", ["this chat"]],
      ["openai-compatible", "OpenAI-compatible · no model set", []],
    ]);
    // Its own profile again: the chat takes the model settings hold now.
    mocks.onChooseProfile?.("ollama");
    await vi.waitFor(() => expect(infos).toEqual(["This chat: Ollama (local) · llama-new"]));
    expect(ctx.picked).toEqual([{ profile: "ollama", modelId: "llama-new" }]);
    expect(settings.provider).toBe("openrouter");
  });

  it("shows a save error instead of throwing (#782)", async () => {
    const errors: string[] = [];
    const infos: string[] = [];
    const ctx = contextFor({ ...DEFAULT_SETTINGS, ollamaModel: "llama-new" }, errors, [], { current: "ollama" }, infos);
    ctx.service.setActiveModel = async () => {
      throw new Error("The chat changed before the model was saved. Pick the model again.");
    };
    await useProfile(ctx, "ollama");
    expect(errors).toEqual(["The chat changed before the model was saved. Pick the model again."]);
    expect(infos).toEqual([]);
  });

  it("does not move a chat to a profile that cannot send", async () => {
    const errors: string[] = [];
    const ctx = contextFor({ ...DEFAULT_SETTINGS, openaiCompatibleApiKey: "k", openaiCompatibleModel: "" }, errors);
    await useProfile(ctx, "openrouter");
    await useProfile(ctx, "openai-compatible");
    expect(errors).toEqual([expect.stringContaining("no API key"), expect.stringContaining("no model set")]);
    expect(ctx.picked).toEqual([]);
  });

  it("a server that does not answer still leaves a way to another profile", async () => {
    mocks.listOpenAICompatibleModels.mockRejectedValue(new Error("offline"));
    const errors: string[] = [];
    await switchModel(contextFor({ ...DEFAULT_SETTINGS, provider: "openai-compatible", openaiCompatibleApiKey: "k" }, errors));
    expect(errors).toEqual(["offline"]);
    expect(mocks.choices).toHaveLength(3);
  });

  it("lists the models of the chat's own custom profile with that profile's key and URL", async () => {
    mocks.listOpenAICompatibleModels.mockResolvedValue([model]);
    const settings: AgenticChatSettings = {
      ...DEFAULT_SETTINGS,
      openaiCompatibleApiKey: "home-key",
      profiles: {
        work: { name: "Work", provider: "openai-compatible", baseUrl: "https://work.example.com/v1", baseUrlCredentials: "", apiFormat: "chat-completions", apiKey: "work-key", model: "w", contextWindow: 0, thinkingLevel: "default" },
      },
    };
    const ctx = contextFor(settings, [], [], { current: "work" });
    await switchModel(ctx);
    expect(mocks.listOpenAICompatibleModels).toHaveBeenCalledWith("work-key", expect.objectContaining({ baseUrl: "https://work.example.com/v1" }));
    mocks.onChoose?.(model);
    await Promise.resolve();
    expect(ctx.picked).toEqual([{ profile: "work", modelId: "model-a" }]);
  });

  it("applies the picked model to the chat's profile, not the settings default", async () => {
    mocks.listOpenAICompatibleModels.mockResolvedValue([model]);
    const settings: AgenticChatSettings = { ...DEFAULT_SETTINGS, provider: "openrouter", openaiCompatibleApiKey: "sk-test" };
    const before = { provider: settings.provider, openrouterModel: settings.openrouterModel, openaiCompatibleModel: settings.openaiCompatibleModel };
    const activeProfile = { current: "openai-compatible" };
    const ctx = contextFor(settings, [], [], activeProfile);

    await switchModel(ctx);
    // The chat's provider changes while the fetched picker is still open (for
    // example its session starts following a new default): the pick still
    // belongs to the provider the list was fetched from.
    settings.provider = "openrouter";
    activeProfile.current = "openrouter";
    mocks.onChoose?.(model);
    await Promise.resolve();

    expect(ctx.picked).toEqual([{ profile: "openai-compatible", modelId: "model-a" }]);
    expect({ provider: settings.provider, openrouterModel: settings.openrouterModel, openaiCompatibleModel: settings.openaiCompatibleModel }).toEqual(before);
  });

  it("cancels the fetch when the chat view closes", async () => {
    let signal: AbortSignal | undefined;
    mocks.listOpenAICompatibleModels.mockImplementationOnce((_key: string, options: { signal?: AbortSignal }) => {
      signal = options.signal;
      return new Promise((_resolve, reject) => {
        options.signal?.addEventListener("abort", () => reject(new Error("Aborted.")));
      });
    });
    const settings: AgenticChatSettings = { ...DEFAULT_SETTINGS, provider: "openai-compatible", openaiCompatibleApiKey: "sk-test" };
    const errors: string[] = [];
    const cleanups: Array<() => void> = [];

    const switching = switchModel(contextFor(settings, errors, cleanups));
    for (const cleanup of cleanups) cleanup();
    await switching;

    expect(signal?.aborted).toBe(true);
    expect(errors).toEqual([]);
  });
});
