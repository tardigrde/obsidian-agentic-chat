# Capability fixtures

- `litellm-*.json`: recorded from a real LiteLLM 1.112.2 proxy on 2026-12-06
  (`model_list`: `gpt-reasoner` → openai/gpt-5-mini, `claude-alias` →
  anthropic/claude-sonnet-4-5, `my-custom` → a model not in LiteLLM's cost
  map, `plain-chat` → openai/gpt-4o-mini). No keys are in the bodies.
- `ollama-show.json`, `lmstudio-models.json`, `llamacpp-props.json`: shapes
  from each project's API docs (no server could run here). Replace with a
  recorded body when one is at hand.
- `openrouter-models.json`, `vercel-models.json`: rows as the live public
  catalogs returned them on 2026-12-06 (quoted in the research for #540; the
  catalogs were not reachable from the session that wrote these files).
