# Agent plugins

Agent plugins are packages in the vault that follow the [Agent Plugins 1.0.0 specification](https://agent-plugins.org). Each package is a folder with a `plugin.json` manifest and optional `skills/` and `mcp.json` components. The folder is the source for the skills and MCP servers it contributes.

## Layout

Plugins live in `.agentic-plugins/` at the vault root. You can change the folder in **Settings > Agentic Chat > Advanced > Agent plugins > Plugins folder**:

```text
.agentic-plugins/
└── my-plugin/
    ├── plugin.json          # required: $schema, name
    ├── skills/
    │   └── summarize/
    │       └── SKILL.md     # skill name + description from frontmatter
    └── mcp.json             # optional: mcpServers map
```

Each folder under `skills/` holds a `SKILL.md`. The `name` and `description` frontmatter fields feed the skill registry, and the body is the skill content. Plugin skills load before built-ins, so a plugin skill with the same name shadows the built-in.

`mcp.json` declares `mcpServers`, currently `streamable-http` only. The loader skips servers with an unsupported transport. Valid servers keep their client state by id: enable toggle, approval, auth, and OAuth. Tool names are `mcp__<server-id>__<tool>`. The server id comes from the package name and the server key.

A plugin with only `mcp.json` (no skills) is valid. The spec allows MCP-only plugins.

A plugin with only `plugin.json` is also valid. Per section 6.2, a missing component location is not an error, so the loader reports `ok` with 0 skills and 0 servers. The `my-skills` package is your personal collection (`skills/<name>/SKILL.md`). The plugin creates it when absent, never overwrites it, and restores it on restart if deleted.

> Built-in skills are served from the plugin code, so an update always ships their current text. A vault skill with the same name overrides a built-in one; `/doctor` notes when that happens. A `builtins` folder left by an older version still overrides them: delete it to get the current text.

## Creating plugins

The settings UI writes real packages:

- **Advanced tab > MCP tools > Add MCP server**: enter a server name and an HTTPS (or loopback HTTP) endpoint, then click **Add MCP server**. The plugin creates a package with that server's `plugin.json` and `mcp.json`. Approval and enable state sit on the server card; authentication, endpoint and tool filters are under its **Advanced** fold. A server in a one-server package can be removed from its card (it asks first). The package owns the endpoint and literal headers.
- **Advanced tab > Agent plugins > New skill…**: create a single-skill package (`skills/<name>/SKILL.md`) with a template. It replaces a same-named package only after you confirm. `/undo` cannot revert a created package.

One limitation remains. `read`, `delete`, and `vault_inspect` listing fall back to disk when the vault index is stale, for example for dot-folders created outside the session. `edit` and `rename` use the index only. If you edit an installed skill's files, restart Obsidian to re-index first. Skill creation always works through the wizard.

## Importing plugins

**Advanced tab > Agent plugins > Install plugin…** brings packages into the vault from a GitHub URL, an archive, or a vault folder (desktop only). See [Installing agent plugins](../guide/install.md#installing-agent-plugins) for the supported input shapes.

- The importer converts Claude, Codex, and Copilot or VS Code packages to Agent Plugins 1.0. It copies skills whole, converts `mcpServers` to `mcp.json`, and drops unsupported fields with warnings.
- Imported packages show their source (`Source:`, for example `github:user/repo`). **Remove** on the Advanced tab (Agent plugins) deletes the package and any MCP servers it contributed.
- Importing over an existing name updates it in place. A package you disabled stays disabled; re-installing does not turn it back on.
- Marketplace catalogs (`marketplace.json`) appear as a pick list. `./`-relative entries install directly. Git, npm, and archive entries are listed with their source but are not fetched.

## Built-in skill package

The self-knowledge, deep-research (web mode), and install-plugin skills ship inside the plugin and are not copied to the vault. A plugin skill with the same name shadows a built-in one.

## Managing plugins

- **Advanced tab > Agent plugins > Installed plugins**: per-plugin enable toggles, spec status, component counts, and open-folder shortcuts. A package you install or create starts enabled. A package found in the plugins folder without an enable record starts disabled, so an existing vault is not activated by surprise; one notice names those packages, and you turn them on here.
- **`/doctor`** in chat: one health panel. It shows aggregate status, then audits every package (manifest validation, skill counts, MCP server counts, skipped transports, spec violations) and adds full runtime diagnostics.

## Spec compliance

- Vendored 1.0.0 JSON Schemas (`plugin.schema.json`, `mcp.schema.json`) validate every package on load.
- A fatal manifest violation rejects only that plugin. Failures inside one plugin never affect the others.
- Packages are plain vault files. You can version them, export them with your vault, and read them on any device. They need no Node runtime, so the same packages work on desktop and mobile.
