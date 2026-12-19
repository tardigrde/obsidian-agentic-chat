import { createModels, createProvider, type Models, type ProviderAuth } from "@earendil-works/pi-ai";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import { obsidianOpenAICompletionsApi, obsidianOpenAIResponsesApi } from "./openai-compatible-request";

/**
 * Auth for self-configured providers: the plugin always passes the key (when
 * one exists) through per-request stream options, so resolution just reports
 * the provider as configured. Local/keyless gateways resolve with no key.
 */
function passthroughAuth(name: string): ProviderAuth {
  return {
    apiKey: {
      name,
      resolve: async ({ credential }) => ({ auth: { apiKey: credential?.key } }),
    },
  };
}

/**
 * The pi-ai `Models` runtime the agent streams through. Routes each request to
 * the provider that owns the model:
 * - `openrouter`: built-in provider, real SSE streaming via fetch.
 * - `ollama`: OpenAI-compatible endpoint, real SSE streaming via fetch.
 * - `openai-compatible`: self-hosted gateways, the same OpenAI clients over
 *   Obsidian's `requestUrl` (no renderer CORS problem; the answer arrives
 *   whole). One provider id serves both wire formats (#587): the `api` map
 *   dispatches on `model.api` — Chat Completions, or Responses when the user
 *   picks that API format in settings.
 *
 * Base URLs and API keys arrive per request (baked into the `Model` built by
 * `buildModel()` and passed via stream options), so the collection is static
 * and never needs rebuilding when settings change.
 */
export function createAgentModels(): Models {
  const models = createModels();
  // The built-in OpenRouter provider speaks Chat Completions only. Responses
  // on OpenRouter is #624; it must keep the privacy routing (zdr,
  // data_collection), which pi-ai sends only on Completions — the
  // OpenAI-compatible provider with an OpenRouter URL does not send it.
  models.setProvider(openrouterProvider());
  models.setProvider(
    createProvider({
      id: "ollama",
      name: "Ollama",
      auth: passthroughAuth("Ollama"),
      models: [],
      // Ollama goes through requestUrl like a gateway: renderer fetch fails
      // network/CORS on a phone while probes over requestUrl may pass (A10-M8).
      api: obsidianOpenAICompletionsApi({ oneAnswer: false }),
    }),
  );
  models.setProvider(
    createProvider({
      id: "openai-compatible",
      name: "OpenAI-compatible",
      auth: passthroughAuth("OpenAI-compatible gateway"),
      models: [],
      api: {
        "openai-completions": obsidianOpenAICompletionsApi(),
        "openai-responses": obsidianOpenAIResponsesApi(),
      },
    }),
  );
  return models;
}

let shared: Models | undefined;

/** Lazily-created shared `Models` collection used by the stream runtimes. */
export function sharedAgentModels(): Models {
  shared ??= createAgentModels();
  return shared;
}
