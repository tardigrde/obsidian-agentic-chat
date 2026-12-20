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

function contextFor(settings: AgenticChatSettings, errors: string[] = [], cleanups: Array<() => void> = []): SlashContext {
  return {
    plugin: {
      settings,
      settingsStore: {
        update: async (change: (current: AgenticChatSettings) => void) => change(settings),
      },
    },
    app: {},
    register: (cleanup: () => void) => cleanups.push(cleanup),
    syncChrome: () => {},
    renderErrorMessage: (message: string) => errors.push(message),
  } as unknown as SlashContext;
}

const model = { id: "model-a", name: "Model A", contextLength: null };

beforeEach(() => {
  mocks.listOpenAICompatibleModels.mockReset();
  mocks.listOpenRouterModels.mockReset();
  mocks.onChoose = null;
});

describe("/model", () => {
  it("applies the picked model to the provider the list came from, even after a provider switch", async () => {
    mocks.listOpenAICompatibleModels.mockResolvedValue([model]);
    const settings: AgenticChatSettings = { ...DEFAULT_SETTINGS, provider: "openai-compatible", openaiCompatibleApiKey: "sk-test" };
    const before = settings.openrouterModel;

    await switchModel(contextFor(settings));
    // The user switches provider while the fetched picker is still open.
    settings.provider = "openrouter";
    mocks.onChoose?.(model);

    expect(settings.openaiCompatibleModel).toBe("model-a");
    expect(settings.openrouterModel).toBe(before);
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
