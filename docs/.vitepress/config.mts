import { defineConfig } from "vitepress";

export default defineConfig({
  title: "Agentic Chat",
  description: "Privacy-first agent-led AI chat for Obsidian.",
  base: "/obsidian-agentic-chat/",
  lastUpdated: true,
  // Internal runbooks stay in the repo but off the public site.
  srcExclude: ["**/live-dogfood.md"],
  head: [
    ["meta", { name: "theme-color", content: "#46648f" }],
    ["meta", { property: "og:type", content: "website" }],
    ["meta", { property: "og:title", content: "Agentic Chat for Obsidian" }],
    ["meta", { property: "og:description", content: "Agent-led AI chat that can read, search, and edit your Obsidian vault through visible tool calls." }],
  ],
  themeConfig: {
    nav: [
      { text: "Guide", link: "/guide/install" },
      { text: "Recipes", link: "/guide/recipes" },
      { text: "Features", link: "/features/" },
      { text: "Reference", link: "/reference/vault-tools" },
      { text: "Development", link: "/development/" },
    ],
    sidebar: [
      {
        text: "Start",
        items: [
          { text: "Overview", link: "/" },
          { text: "Install", link: "/guide/install" },
          { text: "Setup", link: "/guide/setup" },
          { text: "Daily usage", link: "/guide/usage" },
          { text: "Recipes", link: "/guide/recipes" },
          { text: "Choosing a model", link: "/guide/models" },
          { text: "Privacy model", link: "/guide/privacy" },
          { text: "Security", link: "/guide/security" },
          { text: "Troubleshoot", link: "/guide/troubleshoot" },
          { text: "FAQ and glossary", link: "/guide/faq" },
        ],
      },
      {
        text: "Features",
        items: [
          { text: "Feature map", link: "/features/" },
          { text: "Context and control", link: "/features/context-and-control" },
          { text: "Agent workflows", link: "/features/agent-workflows" },
          { text: "Agent plugins", link: "/features/agent-plugins" },
          { text: "Web, MCP, and observability", link: "/features/web-mcp-observability" },
          { text: "Scripts (experimental)", link: "/features/scripts" },
          { text: "Auto mode (experimental)", link: "/features/auto-mode" },
        ],
      },
      {
        text: "Reference",
        items: [
          { text: "Vault tools", link: "/reference/vault-tools" },
          { text: "Slash commands", link: "/reference/slash-commands" },
          { text: "Settings", link: "/reference/settings" },
        ],
      },
      {
        text: "Development",
        items: [
          { text: "1.0.0 release notes", link: "/development/release-notes-1.0.0" },
          { text: "Development guide", link: "/development/" },
          { text: "Testing", link: "/development/testing" },
          { text: "Sabotage", link: "/development/sabotage" },
          { text: "The 1.x contract", link: "/development/contract" },
          { text: "Code comments", link: "/development/comments" },
          { text: "Decision records", link: "/adr/" },
          { text: "Verification", link: "/development/verification" },
          { text: "Evals", link: "/development/evals" },
          { text: "Measuring the factory", link: "/development/measure" },
          { text: "Design lenses", link: "/development/lenses" },
          { text: "UI v2 design", link: "/development/design/ui-v2" },
          { text: "Publishing docs", link: "/reference/publishing-docs" },
        ],
      },
    ],
    search: {
      provider: "local",
    },
    socialLinks: [
      { icon: "github", link: "https://github.com/tardigrde/obsidian-agentic-chat" },
    ],
    editLink: {
      pattern: "https://github.com/tardigrde/obsidian-agentic-chat/edit/main/docs/:path",
      text: "Edit this page on GitHub",
    },
    footer: {
      message: "Released under the MIT License.",
      copyright: "Copyright © 2026 tardigrde",
    },
  },
});
