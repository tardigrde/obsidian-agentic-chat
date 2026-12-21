import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, type AgenticChatSettings } from "../../../src/settings-schema";
import type { SlashContext } from "../../../src/ui/slash/context";
import { switchModel } from "../../../src/ui/slash/model";

const mocks = vi.hoisted(() => ({
  listOpenAICompatibleModels: vi.fn(),
  listOpenRouterModels: vi.fn(),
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
  activeProvider: { current: AgenticChatSettings["provider"] } = { current: settings.provider },
  activeModelId: { current: string } = { current: "" },
  infos: string[] = [],
): SlashContext & { picked: Array<{ provider: string; modelId: string }> } {
  const picked: Array<{ provider: string; modelId: string }> = [];
  return {
    service: {
      getActiveProvider: () => activeProvider.current,
      getActiveModelId: () => activeModelId.current,
      chatBinding: () => ({ sessionPath: "chat-a.jsonl", conversationGeneration: 1 }),
      setActiveModel: async (nextProvider: string, modelId: string) => {
        picked.push({ provider: nextProvider, modelId });
        activeProvider.current = nextProvider as AgenticChatSettings["provider"];
      },
    },
    plugin: { settings },
    app: {},
    register: (cleanup: () => void) => cleanups.push(cleanup),
    syncChrome: () => {},
    renderErrorMessage: (message: string) => errors.push(message),
    renderInfoMessage: (_title: string, entries: Array<[string, string]>) => infos.push(entries.map((e) => e.join(": ")).join("; ")),
    picked,
  } as unknown as SlashContext & { picked: Array<{ provider: string; modelId: string }> };
}

const model = { id: "model-a", name: "Model A", contextLength: null };

beforeEach(() => {
  mocks.listOpenAICompatibleModels.mockReset();
  mocks.listOpenRouterModels.mockReset();
  mocks.onChoose = null;
});

describe("/model", () => {
  it("moves an Ollama chat to the Ollama model from settings, only for this chat (#782)", async () => {
    const settings: AgenticChatSettings = { ...DEFAULT_SETTINGS, provider: "openrouter", ollamaModel: "llama-new" };
    const errors: string[] = [];
    const infos: string[] = [];
    const ctx = contextFor(settings, errors, [], { current: "ollama" }, { current: "llama-old" }, infos);

    await switchModel(ctx);

    expect(ctx.picked).toEqual([{ provider: "ollama", modelId: "llama-new" }]);
    expect(errors).toEqual([]);
    expect(infos).toEqual(["This chat: Ollama · llama-new"]);
    expect(settings.provider).toBe("openrouter");
  });

  it("shows the Ollama /model save error instead of throwing (#782)", async () => {
    const settings: AgenticChatSettings = { ...DEFAULT_SETTINGS, provider: "openrouter", ollamaModel: "llama-new" };
    const errors: string[] = [];
    const infos: string[] = [];
    const ctx = contextFor(settings, errors, [], { current: "ollama" }, { current: "llama-old" }, infos);
    ctx.service.setActiveModel = async () => {
      throw new Error("The chat changed before the model was saved. Pick the model again.");
    };

    await switchModel(ctx);

    expect(errors).toEqual(["The chat changed before the model was saved. Pick the model again."]);
    expect(infos).toEqual([]);
    expect(ctx.picked).toEqual([]);
  });

  it("tells an Ollama chat that already uses the settings model where to change it (#782)", async () => {
    const settings: AgenticChatSettings = { ...DEFAULT_SETTINGS, ollamaModel: "llama-new" };
    const errors: string[] = [];
    const ctx = contextFor(settings, errors, [], { current: "ollama" }, { current: "llama-new" });

    await switchModel(ctx);

    expect(ctx.picked).toEqual([]);
    expect(errors[0]).toContain("Change it in plugin settings");
  });

  it("applies the picked model to the chat's provider, not the settings default", async () => {
    mocks.listOpenAICompatibleModels.mockResolvedValue([model]);
    const settings: AgenticChatSettings = { ...DEFAULT_SETTINGS, provider: "openrouter", openaiCompatibleApiKey: "sk-test" };
    const before = { provider: settings.provider, openrouterModel: settings.openrouterModel, openaiCompatibleModel: settings.openaiCompatibleModel };
    const activeProvider = { current: "openai-compatible" as AgenticChatSettings["provider"] };
    const ctx = contextFor(settings, [], [], activeProvider);

    await switchModel(ctx);
    // The chat's provider changes while the fetched picker is still open (for
    // example its session starts following a new default): the pick still
    // belongs to the provider the list was fetched from.
    settings.provider = "openrouter";
    activeProvider.current = "openrouter";
    mocks.onChoose?.(model);
    await Promise.resolve();

    expect(ctx.picked).toEqual([{ provider: "openai-compatible", modelId: "model-a" }]);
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
