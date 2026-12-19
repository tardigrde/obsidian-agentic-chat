import { slugifyPluginName } from "./plugins/manifest";
import { type App, type ButtonComponent, Notice, Platform, type SettingDefinitionItem, type SettingDefinitionRender } from "obsidian";
import type { AgenticChatHost } from "./plugin-host";
import { type ApprovalPolicy, clearMcpPerToolApprovals, getMcpPerToolApproval, getPerToolApproval, setMcpPerToolApproval } from "./agent/approval";
import { createMcpFetcher } from "./mcp/fetcher";
import {
  DEFAULT_MCP_OAUTH_REDIRECT_URI,
  forgetMcpOAuthTokens,
  hasMcpOAuthAccess,
  MCP_OAUTH_OBSIDIAN_REDIRECT_URI,
  type McpOAuthProgressEvent,
} from "./mcp/oauth";
import {
  normalizeMcpServerId,
  type McpAuthType,
  type McpServerSettings,
} from "./mcp/settings";
import { authenticateAndProbe, probeAndCache } from "./mcp/server-admin";
import { healMcpToolGlobs } from "./mcp/tool-filter";
import { effectiveProxy, DEFAULT_PROXY_SETTINGS } from "./network/proxy";
import { resolveMcpServers } from "./plugins/loader";
import { validateMcpUrl } from "./plugins/manifest";
import {
  block,
  controlDef,
  copyToClipboard,
  fieldControl,
  headingRow,
  renderItemsInto,
  proxyUrlControlDef,
  row,
  secretInputDef,
  validatedControlRow,
  validatedTextRow,
  warning,
} from "./settings-definition-kit";
import { validateServerId, validateServerName, validateToolGlobs } from "./settings-validation";
import {
  clearMcpSecretSlots,
  nextMcpServerId,
  renameMcpServer,
  syncMcpServerToState,
  updateMcpServerEndpoint,
} from "./settings-mcp-edits";
import {
  formatMcpServerSummary,
  formatMcpToolSample,
  mcpAuthProblem,
  mcpEndpointProblem,
  mcpKnownToolLocalName, mcpToolApprovalDescription, mcpToolApprovalTools,
  isSoleServerPackage,
  mcpTestButtonState,
} from "./settings-mcp-state";
import type { AgenticChatSettings, NetworkSettings } from "./settings-schema";
import { confirmWithModal } from "./ui/confirm-modal";
import { errorMessage } from "./utils/errors";
import { showErrorNotice, showNotice } from "./ui/notifications";
/** What the MCP section needs from the settings tab that hosts it. */
export interface McpSettingsHost {
  readonly app: App;
  readonly plugin: AgenticChatHost;
  save(): Promise<void>;
  getControlValue(key: string): unknown;
  setControlValue(key: string, value: unknown): Promise<void>;
  redraw(): void;
  ensurePluginsLoaded(): void;
  /** Drop the once-only plugin load guard so the next redraw reloads packages. */
  invalidatePluginLoad(): void;
}

/** The MCP tab section: global MCP toggles, the add-server form, and one block per server. */
export class McpSettingsSection {
  /** Last test result per server id, shown in the row until the next test. Session only: never stored. */
  /** Last test per server, for the endpoint it ran against: an edited endpoint hides a stale result. */
  private readonly mcpTestStatus = new Map<string, { url: string; text: string }>();
  private pendingMcpServerName = "";
  private pendingMcpServerUrl = "";
  /** Servers whose Advanced fold the user opened; it stays open across a redraw. */
  private readonly openAdvanced = new Set<string>();

  constructor(private readonly host: McpSettingsHost) {}

  private mcpDisplayServers(settings: AgenticChatSettings): McpServerSettings[] {
    const pluginServers = this.host.plugin.pluginService.getLoaded().filter((p) => p.enabled).flatMap((p) => p.mcpServers);
    // Use the same resolution as the runtime: plugin packages own the shape,
    // settings.plugins.mcpState owns the client state.
    return resolveMcpServers(settings, pluginServers);
  }

  definitions(settings: AgenticChatSettings): SettingDefinitionItem[] {
    const enabled = () => settings.mcp.enabled;
    const proxyVisible = () => settings.mcp.enabled;
    return [
      warning(
        "⚠",
        "MCP tools send tool names and arguments to configured remote MCP servers. Only HTTPS " +
          "Streamable HTTP endpoints are supported; stdio and subprocess servers are intentionally unsupported.",
      ),
      controlDef(
        "Enable MCP",
        fieldControl("mcp.enabled"),
        "Discover and register tools from configured HTTPS MCP servers.",
      ),
      block(
        (setting) => {
          const heading = setting.settingEl.createDiv({ cls: "agentic-chat-mcp-heading" });
          heading.createDiv({ text: "Add MCP server", cls: "agentic-chat-mcp-heading-title" });
          heading.createDiv({
            text:
              "Writes a real agent plugin package (plugin.json + mcp.json) into the plugins folder. " +
              "Packages, not settings, own server endpoints after creation.",
            cls: "setting-item-description",
          });
        },
        { name: "Add MCP server", visible: enabled },
      ),
      row(
        "",
        (setting) => {
          setting
            .setClass("agentic-chat-mcp-add")
            .addText((text) =>
              text
                .setPlaceholder("Server name")
                .setValue(this.pendingMcpServerName)
                .onChange((value) => {
                  this.pendingMcpServerName = value;
                }),
            )
            .addText((text) =>
              text
                .setPlaceholder("MCP endpoint URL")
                .setValue(this.pendingMcpServerUrl)
                .onChange((value) => {
                  this.pendingMcpServerUrl = value;
                }),
            )
            .addButton((button) =>
              button.setButtonText("Add MCP server").onClick(async () => {
                const url = this.pendingMcpServerUrl.trim();
                const name = this.pendingMcpServerName.trim();
                if (!name || !url) {
                  showErrorNotice("Agentic Chat MCP: enter a server name and an HTTPS (or loopback HTTP) endpoint.");
                  return;
                }
                try {
                  const problem = validateMcpUrl(url);
                  if (problem !== null) throw new Error(problem);
                  // Creation can fail mid-write (stale tree, a synced folder of that name): show it.
                  const result = await this.host.plugin.pluginService.generateMcpServerPackage({ serverName: name, url });
                  this.pendingMcpServerName = "";
                  this.pendingMcpServerUrl = "";
                  // Drop the once-only load guard so the redraw picks up the new package.
                  this.host.invalidatePluginLoad();
                  const renamed = result.rootPath.split("/").pop() !== slugifyPluginName(name) ? ` "${name}" was taken.` : "";
                  showNotice(`Agentic Chat MCP: created plugin package at ${result.rootPath}.${renamed}`);
                  this.host.redraw();
                } catch (error) {
                  showErrorNotice(`Agentic Chat MCP: ${errorMessage(error)}`);
                }
              }),
            );
        },
        { visible: enabled },
      ),
      block(
        (setting) => {
          // Read the collection at render time: packages and legacy user rows
          // can change while the settings modal stays open.
          this.host.ensurePluginsLoaded();
          const displayServers = this.mcpDisplayServers(settings);
          if (displayServers.length === 0) {
            const disabledPackages = this.host.plugin.pluginService
              .getLoaded()
              .filter((plugin) => !plugin.enabled && plugin.mcpServers.length > 0);
            const disabledCount = disabledPackages.reduce((total, plugin) => total + plugin.mcpServers.length, 0);
            const names = disabledPackages.map((plugin) => `"${plugin.name}"`).join(", ");
            setting.settingEl.createDiv({
              cls: "setting-item-description",
              text:
                disabledPackages.length > 0
                  ? `MCP server${disabledCount === 1 ? "" : "s"} in disabled plugin package${disabledPackages.length === 1 ? "" : "s"} ${names}. ` +
                    `Enable ${disabledPackages.length === 1 ? "it" : "them"} in Advanced > Agent plugins to use ${disabledCount === 1 ? "it" : "them"} here.`
                  : "No MCP servers. Generate a plugin package above, or add a plugin folder with an mcp.json inside the plugin folder.",
            });
            return;
          }
          for (const server of displayServers) {
            const card = setting.settingEl.createDiv({ cls: "agentic-chat-mcp-card" });
            const { main, advanced } = this.mcpServerDefinitions(settings, server);
            renderItemsInto(card, main);
            const fold = card.createEl("details", { cls: "agentic-chat-mcp-advanced" });
            fold.open = this.openAdvanced.has(server.id);
            fold.addEventListener("toggle", () => {
              if (fold.open) this.openAdvanced.add(server.id);
              else this.openAdvanced.delete(server.id);
            });
            fold.createEl("summary", { text: "Advanced" });
            renderItemsInto(fold, advanced);
          }
        },
        { name: "MCP servers", visible: enabled },
      ),
      // Rare and desktop-only (the proxy needs Node networking), so it sits last:
      // a first-time user sees the add form, not a proxy question (U7 #6). It stays
      // visible on a phone: a synced desktop value must stay clearable there.
      row(
        "Network (advanced)",
        (setting) => {
          setting.setHeading().setDesc("Desktop only. Most people leave these empty.");
        },
        { visible: proxyVisible },
      ),
      proxyUrlControlDef(
        this.host,
        "mcp.proxyUrl",
        "Optional MCP-only override. Leave empty to inherit the global network proxy from the Models tab.",
        settings.mcp,
        { visible: proxyVisible },
      ),
      validatedControlRow(this.host, {
        name: "No proxy",
        key: "mcp.noProxy",
        placeholder: DEFAULT_PROXY_SETTINGS.noProxy,
        desc: "Comma-separated hosts/domains that bypass the MCP proxy.",
        extra: { visible: proxyVisible },
      }),
    ];
  }

  private mcpServerDefinitions(
    settings: AgenticChatSettings,
    server: McpServerSettings,
  ): { main: SettingDefinitionItem[]; advanced: SettingDefinitionItem[] } {
    const pluginManaged = server.source === "plugin";
    const items: SettingDefinitionItem[] = [];
    // A package made by "Add MCP server" holds only this server, so removing it is
    // safe. A package with skills or other servers is removed from Advanced > Agent
    // plugins (U7 #5).
    const loadedPackage = pluginManaged
      ? this.host.plugin.pluginService.getLoaded().find((plugin) => plugin.rootPath === server.pluginRoot)
      : undefined;
    const soleServerPackage = isSoleServerPackage(loadedPackage);

    items.push(
      row(server.name || server.id, (setting) => {
        const endpointProblem = mcpEndpointProblem(server.url);
        setting
          .setName(server.name || server.id)
          .setDesc(
            formatMcpServerSummary(server, endpointProblem) +
              (pluginManaged ? ` (managed by ${server.pluginRoot})` : "") +
              (this.mcpTestStatus.get(server.id)?.url === server.url ? ` · ${this.mcpTestStatus.get(server.id)?.text}` : ""),
          )
          .setClass("agentic-chat-mcp-server-header")
          .setClass("agentic-chat-setting-heading-wrap")
          .setHeading();
        let testButton: ButtonComponent | undefined;
        const syncTestButton = (): void => {
          if (!testButton) return;
          const state = mcpTestButtonState(server);
          testButton.setButtonText(state.label).setDisabled(Boolean(state.problem));
        };
        setting.addToggle((toggle) =>
          toggle.setValue(server.enabled).onChange(async (value) => {
            server.enabled = value;
            this.syncMcpServerToState(server);
            await this.host.save();
            this.host.redraw();
          }),
        );
        setting.addButton((button) => {
          testButton = button;
          syncTestButton();
          return button.onClick(async () => {
            const state = mcpTestButtonState(server);
            if (state.problem) {
              showErrorNotice(state.problem);
              syncTestButton();
              return;
            }
            await this.runMcpButtonAction(
              button,
              state.label,
              state.busyLabel,
              server,
              () => (state.needsOAuthSignIn ? this.authenticateAndProbeMcpServer(server) : this.testMcpServer(server)),
            );
            syncTestButton();
          });
        });

        if (server.authType === "oauth" && !mcpTestButtonState(server).needsOAuthSignIn) {
          setting.addButton((button) =>
            button
              .setButtonText("Re-authenticate")
              .setDisabled(Boolean(endpointProblem))
              .onClick(async () => {
                if (endpointProblem) {
                  showErrorNotice(endpointProblem);
                  return;
                }
                await this.runMcpButtonAction(button, "Re-authenticate", "Authenticating...", server, () =>
                  this.authenticateAndProbeMcpServer(server),
                );
              }),
          );
        }

        // A shared package gets no Remove button (a disabled one looked broken); the
        // note below says where to remove it.
        if (!pluginManaged || soleServerPackage) {
          setting.addButton((button) =>
            button
              .setButtonText("Remove")
              .setClass("mod-warning")
              .onClick(async () => {
                if (pluginManaged && loadedPackage) {
                  const confirmed = await confirmWithModal(this.host.app, {
                    title: `Remove ${server.name || server.id}?`,
                    message:
                      `This deletes the "${loadedPackage.rootPath}" package folder, the server, its per-tool approvals ` +
                      "and its saved sign-in. It cannot be undone. Your notes stay.",
                    confirmText: "Remove",
                    destructive: true,
                  });
                  if (!confirmed) return;
                  try {
                    const existed = await this.host.plugin.pluginService.removePackage(loadedPackage.name, loadedPackage.rootPath);
                    // The saved sign-in lives in secret storage, not in the package.
                    clearMcpSecretSlots(this.host.app, server);
                    showNotice(existed ? `Removed ${server.name || server.id}.` : `${server.name || server.id} was already deleted on disk; settings cleaned.`);
                  } catch (error) {
                    showErrorNotice(`Agentic Chat MCP: could not remove ${server.name || server.id}: ${errorMessage(error)}`);
                    return;
                  }
                  this.host.invalidatePluginLoad();
                  await this.host.save();
                  this.host.redraw();
                  return;
                }
                clearMcpPerToolApprovals(settings.approval, server.id);
                clearMcpSecretSlots(this.host.app, server);
                delete settings.plugins.mcpState[server.id];
                await this.host.save();
                this.host.redraw();
              }),
          );
        }
      }),
    );

    // Show banner when server advertised OAuth via 401 but authType is still none/bearer/header
    if (server.pendingOAuthChallenge && server.pendingOAuthResourceUrl) {
      items.push(
        block((setting) => {
          const banner = setting.settingEl.createDiv({ cls: "setting-item-description agentic-chat-oauth-banner" });
          const isNone = server.authType === "none";
          banner.createSpan({
            text: isNone
              ? `This server requires OAuth (resource: ${server.pendingOAuthResourceUrl}). Click Authenticate & test to sign in — no need to change the Authentication dropdown manually.`
              : `This server advertises OAuth (resource: ${server.pendingOAuthResourceUrl}) but is set to ${server.authType}. `,
          });
          if (!isNone) {
            const switchBtn = banner.createEl("button", { text: "Switch to OAuth", cls: "mod-cta" });
            switchBtn.addEventListener("click", () => {
              void (async () => {
                server.authType = "oauth";
                server.pendingOAuthChallenge = undefined;
                server.pendingOAuthResourceUrl = undefined;
                this.syncMcpServerToState(server);
                await this.host.save();
                this.host.redraw();
              })();
            });
          }
        }),
      );
    }

    if (pluginManaged && !soleServerPackage) {
      items.push(
        block((setting) => {
          setting.settingEl.createDiv({
            cls: "setting-item-description",
            text: `Part of the "${server.pluginRoot}" package, which has other servers or skills. Remove the package in Advanced > Agent plugins.`,
          });
        }),
      );
    }

    items.push(
      row("Approval", (setting) => {
        setting.setDesc("Default for this server's tools. A per-tool setting replaces it.").addDropdown((dropdown) =>
          dropdown
            .addOption("ask", "Ask each time")
            .addOption("allow", "Allow automatically")
            .addOption("deny", "Deny")
            .setValue(server.approval)
            .onChange(async (value) => {
              server.approval = value as ApprovalPolicy;
              this.syncMcpServerToState(server);
              await this.host.save();
            }),
        );
      }),
    );
    const main = items.splice(0, items.length);

    items.push(
      validatedTextRow({
        name: "Name",
        desc: "Shown in tool labels and approval prompts.",
        disabled: pluginManaged,
        get: () => server.name,
        validate: validateServerName,
        set: async (raw) => {
          server.name = raw.trim();
          await this.host.save();
        },
      }),
      validatedTextRow({
        name: "Server id",
        desc: "Advanced. Used in local tool names: mcp__<id>__<tool>.",
        disabled: pluginManaged,
        get: () => server.id,
        validate: validateServerId,
        set: async (raw) => {
          renameMcpServer(this.host.app, settings, server, nextMcpServerId(settings, normalizeMcpServerId(raw), server));
          await this.host.save();
        },
      }),
      row("HTTPS endpoint", (setting) => {
        const endpointProblem = mcpEndpointProblem(server.url);
        setting
          .setDesc(endpointProblem || "Streamable HTTP endpoint. Query parameters are preserved. Loopback hosts may use http://.")
          .addText((text) =>
            text
              .setDisabled(pluginManaged)
              .setPlaceholder("https://")
              .setValue(server.url)
              .onChange(async (value) => {
                const result = updateMcpServerEndpoint(this.host.app, settings, server, value);
                await this.host.save();
                if (result.clearedCredentials) showNotice(`${server.name}: cleared MCP credentials for the changed endpoint.`);
                if (result.shouldDisplay) this.host.redraw();
              }),
          );
      }),
    );

    items.push(...this.mcpAuthenticationDefinitions(server));
    items.push(...this.mcpToolFilterDefinitions(server));
    items.push(...this.mcpToolApprovalDefinitions(settings, server));
    return { main, advanced: items };
  }

  private mcpToolFilterDefinitions(server: McpServerSettings): SettingDefinitionItem[] {
    return [
      headingRow("Tool filtering"),
      block((setting) => {
        setting.settingEl.createDiv({
          cls: "setting-item-description",
          text:
            "Ordered allow-then-deny globs for this server's native tool names (the names the MCP server " +
            "reports, not the local mcp__ names shown below). Same dialect as vault ignore: * / ** / ?. " +
            "Enabled is an allowlist (empty = allow all); disabled is a denylist (deny wins). " +
            "Up to 100 patterns, 200 characters each. Examples: * · read_* · *?_danger · tool_*",
        });
      }),
      this.toolGlobRow(
        server,
        "enabledTools",
        "Enabled tools (allowlist)",
        "One glob per line. When non-empty, only tools matching at least one pattern are exposed. Empty allows all.",
        "*\nread_*\n*_safe",
      ),
      this.toolGlobRow(
        server,
        "disabledTools",
        "Disabled tools (denylist)",
        "One glob per line. Any tool matching a disabled pattern is hidden even if it matched the allowlist.",
        "*_danger\nwrite_*\nsecret_*",
      ),
    ];
  }

  private mcpToolApprovalDefinitions(
    settings: AgenticChatSettings,
    server: McpServerSettings,
  ): SettingDefinitionItem[] {
    const items: SettingDefinitionItem[] = [
      row("Tool approvals", (setting) => {
        setting
          .setDesc(server.enabled ? "Per-tool overrides for the last discovered tools. Default follows this server's approval policy." : "Enable this server to refresh its discovered tools. Default follows this server's approval policy.")
          .setClass("agentic-chat-setting-heading-wrap")
          .setHeading();
        if (server.enabled) setting.addButton((button) => button.setButtonText("Refresh tools").onClick(async () => {
          if (server.enabled) await this.refreshMcpKnownTools(server, button);
        }));
      }),
    ];

    if (server.knownTools.length === 0) {
      items.push(
        block((setting) => {
          setting.settingEl.createDiv({
            cls: "setting-item-description",
            text: server.enabled ? "No discovered tools cached yet. Use Refresh tools, Test connection, or Authenticate & test." : "No discovered tools cached yet. Enable the server, then use Refresh tools, Test connection, or Authenticate & test.",
          });
        }),
      );
      return items;
    }

    for (const tool of [...mcpToolApprovalTools(server)].sort((a, b) => a.name.localeCompare(b.name))) {
      const localName = mcpKnownToolLocalName(server, tool);
      const title = tool.title && tool.title !== tool.name ? `${tool.title} (${tool.name})` : tool.name;
      items.push(
        row(title, (setting) => {
          setting.setDesc(mcpToolApprovalDescription(settings.approval, server, tool)).addDropdown((dropdown) =>
            dropdown
              .addOption("default", `Default (${server.approval})`)
              .addOption("allow", "Allow")
              .addOption("ask", "Ask")
              .addOption("deny", "Deny")
              .setValue(getMcpPerToolApproval(settings.approval, server.id, tool.name) ?? getPerToolApproval(settings.approval, localName) ?? "default")
              .onChange(async (value) => {
                setMcpPerToolApproval(settings.approval, server.id, tool.name, value as ApprovalPolicy | "default", localName);
                await this.host.save();
              }),
          );
        }),
      );
    }
    return items;
  }

  private mcpAuthenticationDefinitions(server: McpServerSettings): SettingDefinitionItem[] {
    const authProblem = mcpAuthProblem(server);
    const items: SettingDefinitionItem[] = [
      row("Authentication", (setting) => {
        setting
          .setDesc(authProblem || "Choose how this server authenticates. Secrets are stored in Obsidian secret storage.")
          .addDropdown((dropdown) =>
            dropdown
              .addOption("none", "None")
              .addOption("bearer", "Bearer token")
              .addOption("header", "Static header")
              .addOption("oauth", "OAuth")
              .setValue(server.authType)
              .onChange(async (value) => {
                server.authType = value as McpAuthType;
                if (server.authType === "bearer") server.authHeaderName = "";
                this.syncMcpServerToState(server);
                await this.host.save();
                this.host.redraw();
              }),
          );
      }),
    ];

    if (server.authType === "oauth") {
      items.push(...this.mcpOAuthDefinitions(server));
      return items;
    }

    if (server.authType === "bearer") {
      items.push(
        this.authValueSecretDef(
          server,
          "Bearer token",
          'Paste the token only. If you include "Bearer", Agentic Chat will not add it twice.',
          "token",
        ),
      );
      return items;
    }

    if (server.authType !== "header") return items;

    items.push(
      row("Auth header", (setting) => {
        setting.setDesc("Header name sent with every MCP request.").addText((text) =>
          text
            .setPlaceholder("X-API-Key")
            .setValue(server.authHeaderName)
            .onChange(async (value) => {
              server.authHeaderName = value.trim();
              this.syncMcpServerToState(server);
              await this.host.save();
              this.host.redraw();
            }),
        );
      }),
      this.authValueSecretDef(server, "Auth value", "Header value sent with every MCP request.", "secret header value"),
    );
    return items;
  }

  private mcpOAuthDefinitions(server: McpServerSettings): SettingDefinitionItem[] {
    const authenticated = hasMcpOAuthAccess(server);
    const scopePart = server.oauth.scope ? ` with scopes: ${server.oauth.scope}` : "";
    return [
      row("OAuth status", (setting) => {
        setting
          .setDesc(
            authenticated
              ? `Authenticated${scopePart}.`
              : "Not authenticated. Use the Authenticate & test button in this server's header.",
          )
          .addButton((button) =>
            button
              .setButtonText("Forget token")
              .setDisabled(!server.oauth.accessToken && !server.oauth.refreshToken)
              .onClick(async () => {
                forgetMcpOAuthTokens(server);
                server.knownTools = [];
                this.syncMcpServerToState(server);
                await this.host.save();
                this.host.redraw();
              }),
          );
      }),
      redirectUriRow(
        "OAuth desktop redirect URI",
        "Register this localhost URI with MCP OAuth servers for Obsidian desktop sign-in.",
        DEFAULT_MCP_OAUTH_REDIRECT_URI,
        "MCP OAuth redirect URI",
      ),
      redirectUriRow(
        "OAuth mobile redirect URI",
        "Register this Obsidian URI as an additional redirect when the provider supports mobile app callbacks.",
        MCP_OAUTH_OBSIDIAN_REDIRECT_URI,
        "MCP OAuth mobile redirect URI",
      ),
      row("OAuth client id", (setting) => {
        setting
          .setDesc("Optional. Leave empty to use dynamic client registration when the server supports it.")
          .addText((text) =>
            text.setValue(server.oauth.clientId).onChange(async (value) => {
              server.oauth.clientId = value.trim();
              server.oauth.dynamicClientRegistration = false;
              server.oauth.registeredRedirectUri = "";
              this.syncMcpServerToState(server);
              await this.host.save();
            }),
          );
      }),
      this.secretInputDef({
        name: "OAuth client secret",
        desc: "Optional. Most MCP OAuth servers use public clients with PKCE and no secret.",
        placeholder: "client secret",
        hasValue: () => Boolean(server.oauth.clientSecret),
        onSet: (value) => this.setOAuthClientSecret(server, value),
        onForget: () => this.setOAuthClientSecret(server, ""),
      }),
    ];
  }

  /** One ordered glob list (allow or deny) for this server's native tool names. */
  private toolGlobRow(
    server: McpServerSettings,
    key: "enabledTools" | "disabledTools",
    name: string,
    desc: string,
    placeholder: string,
  ): SettingDefinitionRender {
    return validatedTextRow({
      name,
      desc,
      placeholder,
      multiline: true,
      rows: 3,
      cls: "agentic-chat-system-prompt",
      get: () => (server[key] ?? []).join("\n"),
      validate: validateToolGlobs,
      set: async (raw) => {
        server[key] = healMcpToolGlobs(
          raw
            .split(/\r?\n/)
            .map((line) => line.normalize("NFC").trim())
            .filter((line) => line.length > 0 && !line.startsWith("#")),
        );
        this.syncMcpServerToState(server);
        await this.host.save();
      },
    });
  }

  /** The secret value for bearer and static-header auth. */
  private authValueSecretDef(
    server: McpServerSettings,
    name: string,
    desc: string,
    placeholder: string,
  ): SettingDefinitionRender {
    return this.secretInputDef({
      name,
      desc,
      placeholder,
      hasValue: () => Boolean(server.authHeaderValue),
      onSet: async (value) => {
        server.authHeaderValue = value;
        this.syncMcpServerToState(server);
        await this.host.save();
        this.host.redraw();
      },
      onForget: async () => {
        server.authHeaderValue = "";
        this.syncMcpServerToState(server);
        await this.host.save();
      },
    });
  }

  /** A manual client secret turns off dynamic registration; so does forgetting it. */
  private async setOAuthClientSecret(server: McpServerSettings, value: string): Promise<void> {
    server.oauth.clientSecret = value;
    server.oauth.dynamicClientRegistration = false;
    server.oauth.registeredRedirectUri = "";
    this.syncMcpServerToState(server);
    await this.host.save();
  }

  private async refreshMcpKnownTools(server: McpServerSettings, button?: ButtonComponent): Promise<void> {
    button?.setDisabled(true);
    try {
      const result = await probeAndCache(server, this.adminDeps(server));
      const sample = formatMcpToolSample(result.toolNames);
      showNotice(
        `${server.name}: refreshed ${result.toolCount} tool${result.toolCount === 1 ? "" : "s"}${sample}.`,
      );
      this.host.redraw();
    } catch (error) {
      showErrorNotice(`Agentic chat: ${errorMessage(error)}`);
    } finally {
      button?.setDisabled(false);
    }
  }

  private adminDeps(server: McpServerSettings) {
    return {
      save: () => this.host.save(),
      sync: (changed: McpServerSettings) => this.syncMcpServerToState(changed),
      fetcher: createMcpFetcher(this.effectiveMcpProxySettings()),
      createCallbackReceiver: () =>
        Platform.isMobileApp ? this.host.plugin.createMcpOAuthCallbackReceiver() : undefined,
      // Mobile: the sign-in notice (shown at the authorization-url stage) has the tap target; no auto-open.
      openUrl: Platform.isMobileApp ? () => undefined : undefined,
      onProgress: (event: McpOAuthProgressEvent) => handleMcpOAuthProgress(server, event),
    };
  }

  private async testMcpServer(server: McpServerSettings): Promise<void> {
    const result = await probeAndCache(server, this.adminDeps(server));
    const sample = formatMcpToolSample(result.toolNames);
    showNotice(
      `${server.name}: connected; discovered ${result.toolCount} tool${result.toolCount === 1 ? "" : "s"}${sample}.`,
    );
    this.host.redraw();
  }

  private async authenticateAndProbeMcpServer(server: McpServerSettings): Promise<void> {
    let result: Awaited<ReturnType<typeof authenticateAndProbe>>;
    try {
      result = await authenticateAndProbe(server, this.adminDeps(server));
    } finally {
      endMcpOAuthProgress(server);
    }
    const sample = formatMcpToolSample(result.toolNames);
    showNotice(
      `Authenticated ${server.name}; discovered ${result.toolCount} tool${
        result.toolCount === 1 ? "" : "s"
      }${sample}.`,
    );
    this.host.redraw();
  }

  private effectiveMcpProxySettings(): NetworkSettings {
    const { network, mcp } = this.host.plugin.settings;
    return effectiveProxy(mcp, network);
  }

  private async runMcpButtonAction(
    button: ButtonComponent,
    label: string,
    busyLabel: string,
    server: McpServerSettings,
    action: () => Promise<void>,
  ): Promise<void> {
    button.setDisabled(true);
    button.setButtonText(busyLabel);
    try {
      await action();
      this.mcpTestStatus.set(server.id, { url: server.url, text: "last test: connected" });
      this.host.redraw();
    } catch (error) {
      const msg = errorMessage(error);
      const short = msg.replace(/\s+/g, " ").slice(0, 120);
      this.mcpTestStatus.set(server.id, { url: server.url, text: `last test failed: ${short}` });
      // For OAuth-required (authType none/bearer/header but server advertises resource_metadata), the client already set
      // pendingOAuthChallenge on the server. Show a banner + redraw so Authenticate & test appears without manual dropdown.
      if (msg.includes("requires OAuth") || (error as { resourceUrl?: string })?.resourceUrl) {
        showErrorNotice(`Agentic Chat MCP: ${msg} — check the OAuth banner below.`);
        this.host.redraw();
      } else {
        showErrorNotice(`Agentic Chat MCP: ${msg}`);
        this.host.redraw();
      }
    } finally {
      button.setButtonText(label);
      button.setDisabled(false);
    }
  }

  private secretInputDef(options: Parameters<typeof secretInputDef>[0]): SettingDefinitionRender {
    return secretInputDef(options, () => this.host.redraw());
  }

  private syncMcpServerToState(server: McpServerSettings): void {
    syncMcpServerToState(this.host.plugin.settings, server);
  }
}

/** One live notice per server during sign-in: each stage rewrites it (U7 #12). */
const oauthProgressNotices = new Map<string, Notice>();

const oauthStickyNotices = new Set<string>();

function showMcpOAuthProgress(server: McpServerSettings, message: string): void {
  if (oauthStickyNotices.has(server.id)) return;
  const existing = oauthProgressNotices.get(server.id);
  if (existing) {
    existing.setMessage(message);
    return;
  }
  oauthProgressNotices.set(server.id, showNotice(message, 0));
}

/**
 * Mobile: a WebView blocks a script-opened window after an await (discovery, registration), so the
 * flow cannot open the browser itself. Show a notice with a real tap target instead; the
 * flow keeps waiting for the obsidian:// callback.
 */
function showMobileSignInButtons(server: McpServerSettings, url: string): void {
  oauthProgressNotices.get(server.id)?.hide();
  const notice = showNotice("", 0);
  oauthProgressNotices.set(server.id, notice);
  oauthStickyNotices.add(server.id);
  const box = createFragment();
  box.createDiv({ text: `Sign in to ${server.name}. Tap the button, sign in, then return to Obsidian.` });
  // A real anchor tap is the most reliable way to leave the WebView for the system browser.
  const actions = box.createDiv({ cls: "agentic-chat-signin-actions" });
  actions.createEl("a", {
    text: "Open sign-in page",
    href: url,
    cls: "agentic-chat-signin-open",
    attr: { target: "_blank", rel: "noopener" },
  });
  const copy = actions.createEl("button", { text: "Copy link" });
  copy.addEventListener("click", () => {
    void copyToClipboard(url).then((ok) => copy.setText(ok ? "Copied" : "Copy failed"));
  });
  notice.setMessage(box);
}

/** Close the sign-in notice; the final result or error shows as its own notice. */
export function endMcpOAuthProgress(server: McpServerSettings): void {
  oauthProgressNotices.get(server.id)?.hide();
  oauthProgressNotices.delete(server.id);
  oauthStickyNotices.delete(server.id);
}

export function handleMcpOAuthProgress(server: McpServerSettings, event: McpOAuthProgressEvent): void {
  if (event.stage === "authorization-url") {
    const authorizationUrl = event.detail ?? "";
    if (Platform.isMobileApp && authorizationUrl) {
      showMobileSignInButtons(server, authorizationUrl);
      return;
    }
    console.warn(
      `Agentic Chat MCP OAuth: authorization URL for ${server.name}; copy this into a browser if no tab opens: ${authorizationUrl}`,
    );
    if (authorizationUrl) {
      void copyToClipboard(authorizationUrl).then((copied) => {
        if (copied) {
          // The flow may have ended (browser refused at once) before the clipboard answered.
          if (oauthProgressNotices.has(server.id)) showMcpOAuthProgress(server, "Sign-in link copied. Use it if the browser does not open.");
        } else {
          showNotice(`${server.name}: OAuth authorization URL: ${authorizationUrl}`, 0);
        }
      });
    }
    return;
  }
  if (
    event.stage === "discovery" ||
    event.stage === "registration" ||
    event.stage === "browser-open" ||
    event.stage === "callback-wait"
  ) {
    // The message already names the server.
    showMcpOAuthProgress(server, event.message);
  }
}

/** A read-only redirect URI with a Copy button; falls back to a notice that shows the URI. */
function redirectUriRow(name: string, desc: string, uri: string, label: string): SettingDefinitionRender {
  return row(name, (setting) => {
    setting
      .setDesc(desc)
      .addText((text) => text.setValue(uri).setDisabled(true))
      .addButton((button) =>
        button.setButtonText("Copy").onClick(async () => {
          if (await copyToClipboard(uri)) {
            showNotice(`${label} copied.`);
          } else {
            showNotice(`${label}: ${uri}`);
          }
        }),
      );
  });
}
