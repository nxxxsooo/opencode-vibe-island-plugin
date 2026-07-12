# opencode-vibe-island-plugin — Changelog

<!-- Append-only. Newest date first. -->
<!-- Prefixes: feat / fix / refactor / chore / docs / deploy -->

## Changelog

### 2026-05-05
- **fix**: Fixed Vibe Island multi-session recognition by sending canonical raw `ses_...` IDs, backfilling recent/busy OpenCode sessions on plugin load, and documenting that exact Ghostty jump for multiple attach windows requires `opencode attach --session <ses_...>`.
- **feat**: Published the initial MIT OpenCode Vibe Island plugin repository with native `source: "opencode"` event bridging, real `opencode attach` tty resolution for Ghostty click-to-jump, prompt-title sanitization, config examples, release writeup, README, LICENSE, and project AGENTS.md.
- **fix**: Documented the OpenCode + oh-my-openagent + Vibe Island stacking conflict and the safe local mitigation: load `./plugins/vibe-island.js` before `oh-my-openagent@latest`, then disable only the Claude bridge hook commands inside OpenCode via `opencode-cc-plugin.json`.
