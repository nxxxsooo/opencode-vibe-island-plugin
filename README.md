<div align="center">

# opencode-vibe-island-plugin

Make [Vibe Island](https://vibeisland.app) treat your **OpenCode** sessions as OpenCode sessions — not as Claude — even when you're running [oh-my-openagent](https://www.npmjs.com/package/oh-my-openagent) (formerly oh-my-opencode).

[![License: MIT](https://img.shields.io/badge/license-MIT-5fd4bb)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-macOS-blue)](https://vibeisland.app)
[![Status](https://img.shields.io/badge/status-stable-5eead4)](#)

</div>

> [!NOTE]
> This repository is archived and no longer actively maintained. Vibe Island now provides an official OpenCode integration over SSE and REST, and this author's local setup no longer uses Vibe Island. The code remains available as a historical workaround for Claude-hook forwarding conflicts in stacked OpenCode and oh-my-openagent setups.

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
- Backfills recent or currently busy OpenCode sessions on startup, so sessions opened before the plugin loaded still appear.
- Sends canonical OpenCode session IDs (`ses_...`) to Vibe Island with `source: "opencode"`; it does not prefix IDs with `opencode-`, because Vibe Island treats the prefix as the whole session group.
- Sends events to Vibe Island's Unix socket at `~/.vibe-island/run/vibe-island.sock` with `source: "opencode"`.
- Reads `opencode attach` processes to find terminal `tty` metadata. Exact Ghostty click-to-jump requires the attach command to include `--session <ses_...>` or `-s <ses_...>`; otherwise multiple attach windows with the same server and `--dir` are indistinguishable at the OS/plugin layer, so jump is best-effort.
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

For exact Ghostty click-to-jump when you keep multiple OpenCode attach windows open, attach each window to its session explicitly:

```bash
opencode attach http://127.0.0.1:4096 --dir "$PWD" --session ses_...
```

Plain multi-attach windows like `opencode attach http://127.0.0.1:4096 --dir "$PWD"` all look identical from the plugin process. OpenCode exposes sessions through the server API, but it does not expose which attached TUI window is currently viewing which session. Without `--session`, the plugin can still create separate Vibe Island session cards, but terminal jump can only use a best-effort candidate TTY.

## Verify

Send a real prompt in OpenCode, then check Vibe Island's log:

```bash
tail -f "$HOME/Library/Logs/VibeIsland/vibe-island.log" | grep 'recv event'
```

You should see `source=opencode` (not `source=claude`) and distinct `session=ses_...` values. If the attach command includes `--session ses_...`, clicking the matching session card should jump back to that Ghostty tab.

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
