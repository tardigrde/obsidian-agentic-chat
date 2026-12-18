# Agent plugins

Agent plugins are vault packages in the [Agent Plugins 1.0.0 format](https://agent-plugins.org): a `plugin.json` manifest plus optional `skills/` and `mcp.json` components.

## Layout

Plugins live in `.agentic-plugins/` at the vault root. Change the folder in **Settings > Agentic Chat > Advanced > Agent plugins > Plugins folder**.

```text
.agentic-plugins/my-plugin/
├── plugin.json              # required: $schema, name
├── skills/<name>/SKILL.md   # name + description frontmatter
└── mcp.json                 # optional
```

Each `SKILL.md` takes `name` and `description` from frontmatter for the registry; the body is the skill. Plugin skills load before built-ins and shadow a same-name built-in; `/doctor` notes it.

`mcp.json` declares an `mcpServers` map, currently `streamable-http` only; the loader skips other transports. A server keeps state by id: enable toggle, approval, auth, and OAuth. Tool names are `mcp__<server-id>__<tool>`; the id comes from the package name and the server key.

A plugin with only `mcp.json` is valid (MCP-only is allowed), and so is one with only `plugin.json`: per section 6.2, a missing component location is not an error; the loader reports `ok` with 0 skills and 0 servers.

`my-skills` is your personal package. The plugin creates it when absent, never overwrites it, and restores it on restart if deleted.

> Built-in skills ship in the plugin code, are not copied to the vault, and match the installed version. They show in the list as the `builtins` package; turn it off to hide them from the agent. A `builtins` folder in the vault is a leftover from a version before 1.0.0: the plugin ignores it, so a skill you edited there does not load. Move any edited skill into `my-skills`, then delete the folder.

## Creating plugins

- **Advanced tab > MCP tools > Add MCP server**: enter a name and an HTTPS (or loopback HTTP) endpoint; the plugin writes the package's `plugin.json` and `mcp.json`. The server card holds approval and enable state; auth, endpoint, and tool filters sit under **Advanced**. A one-server package can be removed from its card (it asks first), and the package owns its endpoint and headers.
- **Advanced tab > Agent plugins > New skill…**: create a one-skill package from a template. It replaces a same-name package only after you confirm; `/undo` cannot revert it.

`read`, `delete`, and `vault_inspect` listing fall back to disk when the vault index is stale (for example, dot-folders created outside the session); `edit` and `rename` use the index only. Restart Obsidian after editing an installed skill.

## Importing plugins

**Advanced tab > Agent plugins > Install plugin…** imports from a GitHub URL, an archive, or a vault folder (desktop only); see [Installing agent plugins](../guide/install.md#installing-agent-plugins).

- The importer converts Claude, Codex, and Copilot or VS Code packages to Agent Plugins 1.0: skills are copied whole, `mcpServers` becomes `mcp.json`, and unsupported fields are dropped with warnings.
- Imported packages show their source (`Source:`, for example `github:user/repo`). **Remove** on the Advanced tab asks first, then deletes the package and its MCP servers.
- Importing over an existing name updates it in place; a disabled package stays disabled.
- Marketplace catalogs (`marketplace.json`) are a pick list: `./`-relative entries install; other entries are listed but not fetched.

## Managing plugins

- **Advanced tab > Agent plugins > Installed plugins**: enable toggles, spec status, component counts, and open-folder shortcuts. Packages you install or create start enabled; one found without an enable record starts disabled and is named in one notice, so an existing vault is not activated by surprise.
- **`/doctor`** in chat: one health panel with aggregate status, a per-package audit (manifest validation, component counts, skipped transports, spec violations), and runtime diagnostics.

## Spec compliance

Vendored 1.0.0 JSON Schemas (`plugin.schema.json`, `mcp.schema.json`) validate every package on load; a fatal manifest violation rejects only that plugin. Packages are plain vault files: version them, export them with the vault, and read them anywhere. No Node runtime is needed, so they work on desktop and mobile.
