# Mobile testing

This plugin is not desktop-only (`"isDesktopOnly": false`). Release confidence
needs desktop automation for mobile-incompatible code and phone-width UI, plus a
real Obsidian Mobile smoke pass before mobile-facing changes.

## Automated local gates

```bash
npm run verify:mobile
npm run verify -- app --mobile
```

`verify:mobile` is a static and bundle gate. It fails on unallowlisted
Node/Electron APIs, desktop-only requires in the release bundle, or a README that
stops documenting mobile/desktop auth and networking:

- MCP OAuth uses a localhost callback on desktop and
  `obsidian://agentic-chat-mcp-oauth` on mobile when the provider supports app
  redirects. Localhost-only providers need desktop.
- Plugin HTTP proxy settings use desktop Node networking when configured.

`verify -- app --mobile` builds the e2e bundle, boots Obsidian Desktop under
WDIO with `wdio-obsidian-service` emulation and Chrome phone metrics. CI runs it
on every ready PR (`e2e`). It catches layout and touch regressions in the
composer, settings tabs, approval modal, session list, and long messages. The
runtime is still Electron: it cannot prove the mobile plugin loader, WebView
APIs, iOS/Android secret storage, OS keyboard/touch, file providers, or device
proxy routing.

The lane also runs the scenarios of `acceptance.e2e.ts` that say `phone: true`
or `phone: "only"`. The phone scenarios of `scenarios.e2e.ts` run in the
`release` lane, or with `npm run verify -- app --mobile scenarios`: a real turn at 390 px through the
fake gateway, with the vault, session, and wire checks. See
[Acceptance scenarios](./sabotage.md#acceptance-scenarios).

`npm run build` runs `verify:mobile`, so CI and semantic-release block on it. A
narrow desktop window keeps desktop sidebars; `clip.e2e.ts` covers 390 px.

## Release checklist

Before a release with mobile-facing changes:

1. CI is green at the release commit: `e2e` ran the production boot, full suite,
   and phone-width spec.
2. `npm run verify:mobile` passes locally.
3. Android and iOS smokes (below) are recorded.
4. Release notes name the devices, OS versions, Obsidian version, and known gaps.

## Android device or emulator smoke

You need an Android device or emulator with Obsidian, USB debugging on, `adb devices`
showing the target, and a test vault opened once in Obsidian Mobile.

```bash
npm run build
npm run install:android -- /sdcard/Documents/MyTestVault
```

The script copies `manifest.json`, `main.js`, and `styles.css` to
`<vault>/.obsidian/plugins/agentic-chat/`.

Smoke checklist in Obsidian Mobile:

- Enable **Agentic Chat** in Community plugins; open its sidebar/ribbon entry.
- In settings, switch through Models, Agent, and Advanced, and open the Ignored files,
  Approval, Spend limits, Web, Plugins, and MCP sections.
- Save a provider key and model, reopen settings, and confirm they persist.
- Send a no-tool prompt through a real provider or local gateway. Run `/help`,
  `/doctor`, `/sessions`, and `/new`.
- Ask for a vault read, then a write/edit; check the approval modal is readable
  and touchable.
- Reopen Obsidian and confirm session history persists. Confirm Web and MCP are
  off by default on a fresh install.
- Keep plugin proxy fields empty; use Android/VPN/network proxy routing if needed.
  For MCP OAuth, use a provider that accepts
  `obsidian://agentic-chat-mcp-oauth`, or authenticate on desktop / use bearer
  auth.

Record the device/emulator, Android version, Obsidian version, plugin version,
smoke date, and failures in the release notes or PR. Without this entry, a
mobile-facing release is not fully validated, even when `test:e2e:mobile` passes.

## iOS smoke

iOS installation and automation are constrained from Linux. Copy the assets into
`<vault>/.obsidian/plugins/agentic-chat/`, run the Android checklist, and record
the iOS, Obsidian, and plugin versions, smoke date, and failures in the release
notes or PR.
