# Publishing Docs

The docs site uses VitePress and GitHub Pages.

## Local commands

```bash
npm run docs:dev
npm run docs:build
npm run docs:preview
```

`docs:build` writes `docs/.vitepress/dist`.

## GitHub Pages source

Set **Pages > Build and deployment > Source** to **GitHub Actions**. `.github/workflows/deploy-docs.yml` builds VitePress and deploys it to Pages.

## Base path

The config uses `base: "/obsidian-agentic-chat/"`, matching `https://tardigrde.github.io/obsidian-agentic-chat/`. For a custom domain, use `base: "/"`.
