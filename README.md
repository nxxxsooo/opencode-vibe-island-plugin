<div align="center">

# opencode-vibe-island-plugin

Make [Vibe Island](https://vibeisland.app) treat your **OpenCode** sessions as OpenCode sessions — not as Claude — even when you're running [oh-my-openagent](https://www.npmjs.com/package/oh-my-openagent) (formerly oh-my-opencode).

[![License: MIT](https://img.shields.io/badge/license-MIT-5fd4bb)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-macOS-blue)](https://vibeisland.app)
[![Status](https://img.shields.io/badge/status-stable-5eead4)](#)

</div>

> Not affiliated with Vibe Island. Vibe Island is © Edward Luo / vibeisland.app. This is a community plugin against its documented Unix socket protocol.

---

## What it fixes

If you use **OpenCode** + **Vibe Island** + **oh-my-openagent**, you'll see three problems:

1. **OpenCode sessions show up as Claude** — Vibe Island's notch panel labels them `Claude` because oh-my-openagent's Claude-hook compatibility layer re-runs `vibe-island-bridge --source claude` inside OpenCode.
2. **Click-to-jump to Ghostty silently fails** — those mislabelled records have no `tty`, so Vibe Island has nothing to jump back to.
3. **Session titles get poisoned** — slash commands like `/save` get expanded into long `<auto-slash-command>` blocks; image inputs leave `[Image 1] dashboard:...` placeholders. Both end up as the title in the notch.

This plugin fixes all three.

## How it works

- Subscribes to OpenCode plugin events (`session.*`, `message.part.updated`, `permission.*`, `question.*`).
- Sends them to Vibe Island's Unix socket at `~/.vibe-island/run/vibe-island.sock` with `source: "opencode"`.
- Walks the process tree to find your `opencode attach` terminal's real `tty`, so click-to-jump returns to the correct Ghostty tab.
- Sanitizes user input before it becomes a title: strips `<auto-slash-command>` / `<command-instruction>` blocks and `[Image N]` placeholders.
- Holds the connection for `PermissionRequest` and `AskUserQuestion`, then replies back to OpenCode in-process when Vibe Island decides.

## Install

```bash
mkdir -p ~/.config/opencode/plugins
curl -fsSL https://raw.githubusercontent.com/nxxxsooo/opencode-vibe-island-plugin/main/plugin/vibe-island.js \
  -o ~/.config/opencode/plugins/vibe-island.js
```

Then add it to `~/.config/opencode/opencode.json`. The order matters — list this plugin **before** oh-my-openagent so it owns the Vibe Island bridge:

```json
{
  "plugin": [
    "./plugins/vibe-island.js",
    "oh-my-openagent@latest"
  ]
}
```

If you use oh-my-openagent's Claude-hook compatibility layer, also disable the Claude bridge from re-firing inside OpenCode. Create or edit `~/.config/opencode/opencode-cc-plugin.json`:

```json
{
  "disabledHooks": {
    "PreToolUse":       ["vibe-island-bridge"],
    "PostToolUse":      ["vibe-island-bridge"],
    "UserPromptSubmit": ["vibe-island-bridge"],
    "Stop":             ["vibe-island-bridge"],
    "PreCompact":       ["vibe-island-bridge"]
  }
}
```

Restart OpenCode (`oc-restart` if you have it, or just kill the server and reattach).

## Verify

Send a real prompt in OpenCode, then check Vibe Island's log:

```bash
tail -f "$HOME/Library/Logs/VibeIsland/vibe-island.log" | grep 'recv event'
```

You should see `source=opencode` (not `source=claude`) and clicking the session card should jump back to your Ghostty tab.

## Why a community plugin?

OpenCode's plugin loader is well-defined; Vibe Island's socket protocol is documented enough to integrate against. But out of the box, when you stack OpenCode + oh-my-openagent's Claude-hook compatibility layer + Vibe Island's auto-config, three pieces all try to bridge the same events and the wrong one wins. This repo carries one focused plugin that wins cleanly.

If Vibe Island ships official OpenCode auto-config that handles oh-my-openagent's hook forwarding, this repo becomes redundant — that's a good outcome.

## Files

```
plugin/vibe-island.js              # the plugin
examples/opencode-cc-plugin.json   # disable the Claude bridge inside OpenCode
examples/opencode.json.snippet.json
examples/oh-my-openagent.snippet.json
docs/release-2026-05-05.md         # writeup of the original local fix
```

## License

MIT. See [LICENSE](LICENSE).
