# opencode-vibe-island-plugin

## Overview
Community OpenCode plugin that bridges OpenCode session/permission/question events to Vibe Island's Unix socket. Solves OMO compat-layer mislabeling OpenCode as Claude and breaking Ghostty click-to-jump.

## Layout
- `plugin/vibe-island.js` — single-file plugin (ES module, default export).
- `examples/` — config snippets to drop into `~/.config/opencode/`.
- `docs/release-2026-05-05.md` — writeup of the original local fix.

## Patterns & Conventions
- Source of truth for the plugin lives here. The author runs the same code at `~/.config/opencode/plugins/vibe-island.js`; keep that copy in sync via curl from raw GitHub.
- No external runtime deps. Uses Node `net` + `child_process` only.
- Vibe Island socket: `~/.vibe-island/run/vibe-island.sock`. Protocol fields: `session_id`, `source: "opencode"`, `hook_event_name`, `cwd`, `tty`, `_tty`, `pid`, `_terminal_pid`, `_server_port`.

## Resolved Issues
- OMO Claude-hook compatibility layer re-firing `vibe-island-bridge --source claude` inside OpenCode → fixed by `examples/opencode-cc-plugin.json` disabling those hook commands inside OpenCode while leaving Claude Code's own usage untouched.
- Plugin order matters: list this plugin BEFORE `oh-my-openagent@latest` in `opencode.json`.
