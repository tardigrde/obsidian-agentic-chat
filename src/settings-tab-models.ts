import { type SettingDefinitionItem } from "obsidian";
import {
  apiFormatFromBaseUrl,
  DEFAULT_OPENAI_COMPATIBLE_BASE_URL,
  DEFAULT_OLLAMA_BASE_URL,
  listOpenRouterModels,
  type OpenAICompatibleApiFormat,
} from "./llm/models";
import { createProxiedFetcher } from "./mcp/fetcher";
import { DEFAULT_PROXY_SETTINGS } from "./network/proxy";
import {
  apiKeyWarning,
  controlDef,
  fieldControl,
  fieldNumberRow,
  headingRow,
  proxyUrlControlDef,
  row,
  urlCredentialsNote,
  validatedControlRow,
} from "./settings-definition-kit";
import { sameUrlOrigin } from "./utils/url";
import { PROVIDER_LABELS, type AgenticChatSettings } from "./settings-schema";
import { ModelSuggestModal } from "./ui/model-suggest-modal";
import { errorMessage } from "./utils/errors";
import type { SettingsTabHost } from "./settings-tab-host";
import { showErrorNotice } from "./ui/notifications";

export interface OpenAICompatiblePreset {
  id: string;
  label: string;
  baseUrl: string;
  modelPlaceholder: string;
  apiKeyPlaceholder: string;
  privacy: "local" | "hosted";
  description: string;
}

export const OPENAI_COMPATIBLE_PRESETS: OpenAICompatiblePreset[] = [
  {
    id: "openwebui",
    label: "OpenWebUI (local/default)",
    baseUrl: DEFAULT_OPENAI_COMPATIBLE_BASE_URL,
    modelPlaceholder: "qwen2.5-coder",
    apiKeyPlaceholder: "sk-...",
    privacy: "local",
    description: "Local gateway; requests stay on the machine or network where OpenWebUI is running.",
  },
  {
    id: "lm-studio",
    label: "LM Studio",
    baseUrl: "http://localhost:1234/v1",
    modelPlaceholder: "use the loaded LM Studio model id",
    apiKeyPlaceholder: "lm-studio",
    privacy: "local",
    description: "Local desktop server on LM Studio's default OpenAI-compatible port.",
  },
  {
    id: "vllm",
    label: "vLLM",
    baseUrl: "http://localhost:8000/v1",
    modelPlaceholder: "served-model-name",
    apiKeyPlaceholder: "token-or-empty",
    privacy: "local",
    description: "Self-hosted vLLM OpenAI-compatible server on its default HTTP port.",
  },
  {
    id: "llama-cpp",
    label: "llama.cpp",
    baseUrl: "http://localhost:8080/v1",
    modelPlaceholder: "gpt-3.5-turbo",
    apiKeyPlaceholder: "sk-no-key-required",
    privacy: "local",
    description: "Self-hosted llama.cpp server on its documented OpenAI-compatible base URL.",
  },
  {
    id: "chutes",
    label: "Chutes",
    baseUrl: "https://llm.chutes.ai/v1",
    modelPlaceholder: "deepseek-ai/DeepSeek-V3.1",
    apiKeyPlaceholder: "chutes-...",
    privacy: "hosted",
    description: "Hosted OpenAI-compatible gateway; prompts leave the vault for Chutes and the selected model.",
  },
  {
    id: "venice",
    label: "Venice.ai",
    baseUrl: "https://api.venice.ai/api/v1",
    modelPlaceholder: "zai-org-glm-5-1",
    apiKeyPlaceholder: "venice-...",
    privacy: "hosted",
    description: "Hosted Venice API endpoint; prompts leave the vault for Venice and the selected model.",
  },
];

export function openAICompatiblePresetForBaseUrl(baseUrl: string): OpenAICompatiblePreset | undefined {
  const normalized = baseUrl.trim().replace(/\/+$/, "");
  return OPENAI_COMPATIBLE_PRESETS.find((preset) => preset.baseUrl.replace(/\/+$/, "") === normalized);
}

export function applyOpenAICompatiblePreset(settings: AgenticChatSettings, presetId: string): boolean {
  const preset = OPENAI_COMPATIBLE_PRESETS.find((candidate) => candidate.id === presetId);
  if (!preset) return false;
  settings.provider = "openai-compatible";
  // A preset on another server must not carry the stored user:pass@ there (RW-13).
  if (!sameUrlOrigin(settings.openaiCompatibleBaseUrl, preset.baseUrl)) settings.openaiCompatibleBaseUrlCredentials = "";
  settings.openaiCompatibleBaseUrl = preset.baseUrl;
  // The preset's own URL names its format (today every preset is Chat
  // Completions); derive it, never hardcode, so a future Responses preset works.
  settings.openaiCompatibleApiFormat = apiFormatFromBaseUrl(preset.baseUrl) ?? "chat-completions";
  return true;
}

/** The API format dropdown labels, keyed by the stored setting value (#587). */
const API_FORMAT_LABELS: Record<OpenAICompatibleApiFormat, string> = {
  "chat-completions": "Chat Completions",
  responses: "Responses",
};

export function modelsDefinitions(settings: AgenticChatSettings, host: SettingsTabHost): SettingDefinitionItem[] {
  const items: SettingDefinitionItem[] = [
    controlDef(
      "Model provider",
      fieldControl("provider", { labels: PROVIDER_LABELS }),
      "Default provider for new chats. OpenRouter with privacy routing, local Ollama, or any OpenAI-compatible gateway.",
    ),
  ];

  if (settings.provider === "openrouter") {
    items.push(...openRouterDefinitions(settings, host));
  } else if (settings.provider === "openai-compatible") {
    items.push(...openAICompatibleDefinitions(settings, host));
  } else {
    items.push(...ollamaDefinitions(host));
  }
  // The proxy is rarely needed: it comes last, after the provider's own settings.
  items.push(
    headingRow("Network proxy (advanced)"),
    proxyUrlControlDef(
      host,
      "network.proxyUrl",
      "Optional HTTP proxy for plugin-owned network calls: OpenRouter/OpenAI-compatible chat, model browsing, web tools, and MCP unless MCP overrides it.",
      settings.network,
    ),
    validatedControlRow(host, {
      name: "No proxy",
      key: "network.noProxy",
      placeholder: DEFAULT_PROXY_SETTINGS.noProxy,
      desc: "Comma-separated hosts/domains that bypass the plugin proxy.",
    }),
  );
  return items;
}

export function openRouterDefinitions(settings: AgenticChatSettings, host: SettingsTabHost): SettingDefinitionItem[] {
  return [
    apiKeyWarning(),
    host.secretInputDef({
      name: "OpenRouter API key",
      desc: "Create one at openrouter.ai/keys.",
      placeholder: "sk-or-...",
      hasValue: () => Boolean(settings.openrouterApiKey),
      onSet: async (value) => {
        settings.openrouterApiKey = value;
        await host.save();
      },
      onForget: async () => {
        settings.openrouterApiKey = "";
        await host.save();
      },
    }),
    row("Model", (setting) => {
      setting
        .setDesc('Default OpenRouter model id for new chats. "Browse" lists models that support tool calling.')
        .addText((text) =>
          text
            .setPlaceholder("deepseek/deepseek-v4.1-flash")
            .setValue(settings.openrouterModel)
            .onChange(async (value) => {
              await host.setControlValue("openrouterModel", value);
            }),
        )
        .addButton((button) =>
          button.setButtonText("Browse").onClick(async () => {
            if (!settings.openrouterApiKey) {
              showErrorNotice("Set your OpenRouter API key first.");
              return;
            }
            button.setDisabled(true);
            try {
              const models = (
                await listOpenRouterModels(settings.openrouterApiKey, {
                  zdr: settings.privacy.requireZDR,
                  denyDataCollection: settings.privacy.denyDataCollection,
                  fetcher: createProxiedFetcher(settings.network),
                })
              )
                .filter((model) => model.supportsTools)
                .sort((a, b) => a.id.localeCompare(b.id));
              new ModelSuggestModal(host.app, models, (model) => {
                void host.setControlValue("openrouterModel", model.id).then(() => host.redraw());
              }).open();
            } catch (error) {
              showErrorNotice(`Agentic chat: ${errorMessage(error)}`);
            } finally {
              button.setDisabled(false);
            }
          }),
        );
    }),
    headingRow("Provider data policy"),
    controlDef(
      "Deny prompt logging and training",
      fieldControl("privacy.denyDataCollection"),
      'Only route to providers that do not store or train on prompts (data policy "deny").',
    ),
    controlDef(
      "Require zero data retention",
      fieldControl("privacy.requireZDR"),
      "On by default. Only route to ZDR endpoints; some models may have no compliant provider — pick another model or use Ollama.",
    ),
    controlDef(
      "Allow provider fallbacks",
      fieldControl("privacy.allowFallbacks"),
      "Let OpenRouter fall back to other still-compliant providers when the preferred one is down.",
    ),
  ];
}

export function ollamaDefinitions(host: SettingsTabHost): SettingDefinitionItem[] {
  return [
    validatedControlRow(host, {
      name: "Ollama server URL",
      key: "ollamaBaseUrl",
      // Save on blur or Enter: typing through other hosts must not forget stored credentials (RW-13).
      commitOn: "change",
      placeholder: DEFAULT_OLLAMA_BASE_URL,
      desc: `Base URL of your local Ollama server. The OpenAI-compatible endpoint is derived as <url>/v1.${urlCredentialsNote(storedText(host, "ollamaBaseUrlCredentials"))}`,
    }),
    controlDef(
      "Model",
      fieldControl("ollamaModel", { placeholder: "llama3.1" }),
      "Default model for new chats. An installed Ollama model tag, e.g. llama3.1 or qwen2.5-coder.",
    ),
  ];
}

export function openAICompatibleDefinitions(
  settings: AgenticChatSettings,
  host: SettingsTabHost,
): SettingDefinitionItem[] {
  const activePreset = openAICompatiblePresetForBaseUrl(settings.openaiCompatibleBaseUrl);
  return [
    apiKeyWarning(),
    row("Gateway preset", (setting) => {
      setting
        .setDesc(
          activePreset
            ? activePreset.description
            : "Optional shortcut for common OpenAI-compatible gateways. Choose one to fill the Base URL; edit fields below for custom gateways.",
        )
        .addDropdown((dropdown) => {
          dropdown.addOption("", "Custom");
          for (const preset of OPENAI_COMPATIBLE_PRESETS) {
            dropdown.addOption(preset.id, preset.label);
          }
          dropdown.setValue(activePreset?.id ?? "").onChange(async (value) => {
            if (!value) return;
            applyOpenAICompatiblePreset(settings, value);
            await host.save();
            host.redraw();
          });
        });
    }),
    validatedControlRow(host, {
      name: "Base URL",
      key: "openaiCompatibleBaseUrl",
      // Saving infers the API format from the text, so save on blur or Enter
      // only: typing through ".../responses" must not flip it mid-edit.
      commitOn: "change",
      // Neutral: the placeholder can be read as the field's name, so it must
      // not look like a saved value (chaos A16).
      placeholder: "https://gateway.example.com/v1",
      desc: `Base URL of an OpenAI-compatible gateway. A pasted /chat/completions or /responses endpoint is accepted and sets the API format. Bare OpenWebUI roots are resolved to /api for Chat Completions; with Responses, enter the full API base (for example http://localhost:3000/api).${urlCredentialsNote(settings.openaiCompatibleBaseUrlCredentials)}`,
    }),
    controlDef(
      "API format",
      fieldControl("openaiCompatibleApiFormat", { labels: API_FORMAT_LABELS }),
      "Chat Completions (POST /chat/completions) fits most gateways. Choose Responses for an endpoint that offers only POST /responses.",
    ),
    host.secretInputDef({
      name: "API key",
      desc: "Bearer token for the configured OpenAI-compatible gateway.",
      placeholder: activePreset?.apiKeyPlaceholder ?? "sk-...",
      hasValue: () => Boolean(settings.openaiCompatibleApiKey),
      onSet: async (value) => {
        settings.openaiCompatibleApiKey = value;
        await host.save();
      },
      onForget: async () => {
        settings.openaiCompatibleApiKey = "";
        await host.save();
      },
    }),
    controlDef(
      "Model",
      fieldControl("openaiCompatibleModel", { placeholder: activePreset?.modelPlaceholder ?? "qwen2.5-coder" }),
      "Default model for new chats. Model id exposed by the configured gateway.",
    ),
    fieldNumberRow(host, "openaiCompatibleContextWindow", {
      name: "Context window (tokens)",
      emptyValue: 0,
      desc:
        "Optional. 0 auto-detects from the OpenRouter catalog for the same model slug (best effort). " +
        "Set the real value (e.g. 128000) if your gateway exposes a different window than " +
        "OpenRouter; this drives the context bar and auto-compaction.",
    }),
  ];
}

/** A stored text value for a row note; a host without the value gives "". */
function storedText(host: SettingsTabHost, key: string): string {
  const value = host.getControlValue?.(key);
  return typeof value === "string" ? value : "";
}
