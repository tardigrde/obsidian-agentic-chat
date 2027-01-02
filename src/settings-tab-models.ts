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
import { defaultProfileId, resolveProfile, type ProfilePatch, type ResolvedProfile } from "./profile-settings";
import { profileDefinitions } from "./settings-tab-profiles";
import { sameUrlOrigin } from "./utils/url";
import type { AgenticChatSettings } from "./settings-schema";
import { ModelSuggestModal } from "./ui/model-suggest-modal";
import { errorMessage } from "./utils/errors";
import type { SettingsTabHost } from "./settings-tab-host";
import { showErrorNotice } from "./ui/notifications";
import { openDialog } from "./ui/open-dialogs";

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

function openAICompatiblePresetPatch(currentBaseUrl: string, presetId: string): ProfilePatch | undefined {
  const preset = OPENAI_COMPATIBLE_PRESETS.find((candidate) => candidate.id === presetId);
  if (!preset) return undefined;
  const patch: ProfilePatch = {
    baseUrl: preset.baseUrl,
    // The preset's own URL names its format (today every preset is Chat
    // Completions); derive it, never hardcode, so a future Responses preset works.
    apiFormat: apiFormatFromBaseUrl(preset.baseUrl) ?? "chat-completions",
  };
  // A preset on another server must not carry stored URL credentials or the previous server's API key (RW-13).
  if (!sameUrlOrigin(currentBaseUrl, preset.baseUrl)) {
    patch.baseUrlCredentials = "";
    if (currentBaseUrl.trim() !== "") patch.apiKey = "";
  }
  return patch;
}

export function applyOpenAICompatiblePreset(settings: AgenticChatSettings, presetId: string): boolean {
  const patch = openAICompatiblePresetPatch(settings.openaiCompatibleBaseUrl, presetId);
  if (!patch) return false;
  if (patch.baseUrlCredentials !== undefined) settings.openaiCompatibleBaseUrlCredentials = patch.baseUrlCredentials;
  if (patch.apiKey !== undefined) settings.openaiCompatibleApiKey = patch.apiKey;
  if (patch.baseUrl !== undefined) settings.openaiCompatibleBaseUrl = patch.baseUrl;
  if (patch.apiFormat !== undefined) settings.openaiCompatibleApiFormat = patch.apiFormat;
  return true;
}

/** The API format dropdown labels, keyed by the stored setting value (#587). */
const API_FORMAT_LABELS: Record<OpenAICompatibleApiFormat, string> = {
  "chat-completions": "Chat Completions",
  responses: "Responses",
};

/** The resolved profile currently shown in the Models section. Read-only; write through `host.updateProfile`. */
type ProfileSetup = () => ResolvedProfile;

export function modelsDefinitions(settings: AgenticChatSettings, host: SettingsTabHost): SettingDefinitionItem[] {
  const items: SettingDefinitionItem[] = [...profileDefinitions(settings, host)];
  // Read again on every use: the rows stay mounted while the profile changes.
  const setup: ProfileSetup = () => {
    const live = host.plugin.settings;
    return resolveProfile(live, host.editedProfileId()) ?? resolveProfile(live, defaultProfileId(live))!;
  };
  const { provider } = setup();
  if (provider === "openrouter") {
    items.push(...openRouterDefinitions(setup, host));
  } else if (provider === "openai-compatible") {
    items.push(...openAICompatibleDefinitions(setup, host));
  } else {
    items.push(...ollamaDefinitions(host));
  }
  // Shared by all profiles and rarely needed: it comes last, after the provider's own settings.
  items.push(
    headingRow("Network proxy (all profiles, advanced)"),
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

export function openRouterDefinitions(setup: ProfileSetup, host: SettingsTabHost): SettingDefinitionItem[] {
  return [
    apiKeyWarning(),
    host.secretInputDef({
      name: "OpenRouter API key",
      desc: "Create one at openrouter.ai/keys.",
      placeholder: "sk-or-...",
      hasValue: () => Boolean(setup().apiKey),
      onSet: (value) => host.updateProfile({ apiKey: value }),
      onForget: () => host.updateProfile({ apiKey: "" }),
    }),
    row("Model", (setting) => {
      setting
        .setDesc('OpenRouter model id for new chats with this profile. "Browse" lists models that support tool calling.')
        .addText((text) =>
          text
            .setPlaceholder("deepseek/deepseek-v4.1-flash")
            .setValue(setup().model)
            .onChange(async (value) => {
              await host.setControlValue("openrouterModel", value);
            }),
        )
        .addButton((button) =>
          button.setButtonText("Browse").onClick(async () => {
            const profile = setup();
            const settings = host.plugin.settings;
            // The list is for this profile's key: the pick is saved only while it is still shown.
            const profileId = host.editedProfileId();
            if (!profile.apiKey) {
              showErrorNotice("Set your OpenRouter API key first.");
              return;
            }
            button.setDisabled(true);
            try {
              const models = (
                await listOpenRouterModels(profile.apiKey, {
                  zdr: settings.privacy.requireZDR,
                  denyDataCollection: settings.privacy.denyDataCollection,
                  fetcher: createProxiedFetcher(settings.network),
                })
              )
                .filter((model) => model.supportsTools)
                .sort((a, b) => a.id.localeCompare(b.id));
              openDialog(host.plugin, new ModelSuggestModal(host.app, models, (model) => {
                if (host.editedProfileId() !== profileId) {
                  showErrorNotice("The edited profile changed. The model was not saved.");
                  return;
                }
                void host.setControlValue("openrouterModel", model.id).then(() => host.redraw());
              }));
            } catch (error) {
              showErrorNotice(`Agentic chat: ${errorMessage(error)}`);
            } finally {
              button.setDisabled(false);
            }
          }),
        );
    }),
    headingRow("Provider data policy (all OpenRouter profiles)"),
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
      "Model for new chats with this profile. An installed Ollama model tag, e.g. llama3.1 or qwen2.5-coder.",
    ),
  ];
}

export function openAICompatibleDefinitions(
  setup: ProfileSetup,
  host: SettingsTabHost,
): SettingDefinitionItem[] {
  const profile = setup();
  const activePreset = openAICompatiblePresetForBaseUrl(profile.baseUrl);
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
            const patch = openAICompatiblePresetPatch(setup().baseUrl, value);
            if (!patch) return;
            await host.updateProfile(patch);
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
      desc: `Base URL of an OpenAI-compatible gateway. A pasted /chat/completions or /responses endpoint is accepted and sets the API format. Bare OpenWebUI roots are resolved to /api for Chat Completions; with Responses, enter the full API base (for example http://localhost:3000/api).${urlCredentialsNote(profile.baseUrlCredentials)}`,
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
      hasValue: () => Boolean(setup().apiKey),
      onSet: (value) => host.updateProfile({ apiKey: value }),
      onForget: () => host.updateProfile({ apiKey: "" }),
    }),
    controlDef(
      "Model",
      fieldControl("openaiCompatibleModel", { placeholder: activePreset?.modelPlaceholder ?? "qwen2.5-coder" }),
      "Model for new chats with this profile. Model id exposed by the configured gateway.",
    ),
    fieldNumberRow(host, "openaiCompatibleContextWindow", {
      name: "Context window (tokens)",
      emptyValue: 0,
      // Saved after a pause in typing, to the profile it was typed for.
      bind: () => {
        const profileId = host.editedProfileId();
        return (value) => host.updateProfile({ contextWindow: value }, profileId);
      },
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
