# Install

Agentic Chat runs on Obsidian desktop and mobile (Obsidian 1.13.0 or newer).
Agent plugins are separate vault packages ([below](#installing-agent-plugins)).

## From Obsidian community plugins

1. Open Obsidian settings.
2. Open **Community plugins** and disable restricted mode if Obsidian asks.
3. Choose **Browse**, then search for **Agentic Chat**.
4. Install and enable the plugin.

Recommended: Obsidian handles updates through the community plugin directory.

## Via BRAT

Use [BRAT](https://github.com/TfTHacker/obsidian42-brat) for pre-release builds.

1. Install and enable BRAT.
2. Add `tardigrde/obsidian-agentic-chat` as a beta plugin.
3. Let BRAT install or update the plugin from GitHub releases.

## Manual install

1. Download `main.js`, `manifest.json`, and `styles.css` from the latest GitHub
   release.
2. Copy them into `<your vault>/.obsidian/plugins/agentic-chat/`.
3. Reload Obsidian.
4. Enable **Agentic Chat** under **Settings > Community plugins**.

## Installing agent plugins

Agent plugins are packages (a `plugin.json`, optional `skills/` and `mcp.json`)
that live in your vault as plain files, with no Node runtime or build step. See
[Agent plugins](../features/agent-plugins.md#importing-plugins).

Open **Settings > Agentic Chat > Advanced** (Agent plugins) and use **Install
plugin…**. Supported inputs:

- a **GitHub URL**: `owner/repo` shorthand, a `github.com/owner/repo` tree, blob,
  or raw URL, or a `.zip`, `.tar.gz`, or `.tgz` archive URL (a release asset or
  `codeload` tarball);
- an **archive** from disk: `.zip`, `.tar.gz`, or `.tgz`;
- a **vault folder** (desktop only): an agent plugin package, a Claude Code,
  Codex, or Copilot plugin, or a marketplace catalog.

The importer converts Claude (`.claude-plugin/`), Codex (`.codex-plugin/`), and
Copilot or VS Code (`.plugin/`) packages to Agent Plugins 1.0. It drops unsupported fields (stdio transports,
`headersHelper`, `displayName`) with warnings in the install summary. Imported
MCP servers are **disabled by default**; check the endpoints, then enable them
under MCP tools. A disabled server has **Test connection** (it does not enable the
server) but no **Refresh tools**; enable it to refresh its tool list.

Re-installing a package with the same name replaces its files, so `mcp.json`
edits are lost; per-server settings (enabled, sign-in, approval) are kept by
server id. **New skill…** makes a single-skill package; **Remove** asks first,
then deletes a package and its MCP servers. Built-in skills stay inside the
plugin. To author a package, run `/skill install-plugin` (or `/install-plugin`).
