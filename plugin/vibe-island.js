// opencode-vibe-island-plugin
// Community-maintained OpenCode plugin that bridges OpenCode events
// to the Vibe Island (https://vibeisland.app) macOS app.
//
// This file is NOT the plugin shipped by Vibe Island. It is a clean
// reimplementation against Vibe Island's documented Unix socket protocol
// (~/.vibe-island/run/vibe-island.sock) so that OpenCode users running
// oh-my-openagent / oh-my-opencode can:
//   1. Mark sessions with source=opencode (not source=claude).
//   2. Carry tty/pid metadata so Ghostty click-to-jump works.
//   3. Sanitize auto-slash-command and [Image N] noise out of titles.
//
// MIT License. Not affiliated with Vibe Island. Vibe Island is a product
// of Edward Luo / vibeisland.app.

import { connect } from "net";

const SOCKET = require("os").homedir() + "/.vibe-island/run/vibe-island.sock";

function sendToSocket(json) {
  return new Promise((resolve) => {
    try {
      const sock = connect({ path: SOCKET }, () => {
        sock.write(JSON.stringify(json));
        sock.end();
        resolve(true);
      });
      sock.on("error", () => resolve(false));
      sock.setTimeout(3000, () => { sock.destroy(); resolve(false); });
    } catch { resolve(false); }
  });
}

function sendAndWaitResponse(json, timeoutMs = 300000) {
  return new Promise((resolve) => {
    try {
      const sock = connect({ path: SOCKET }, () => sock.write(JSON.stringify(json)));
      let buf = "";
      sock.on("data", (data) => { buf += data.toString(); });
      sock.on("end", () => { try { resolve(JSON.parse(buf)); } catch { resolve(null); } });
      sock.on("error", () => resolve(null));
      sock.setTimeout(timeoutMs, () => { sock.destroy(); resolve(null); });
    } catch { resolve(null); }
  });
}

export default async ({ client, serverUrl }) => {
  const pid = process.pid;
  const serverPort = serverUrl ? parseInt(serverUrl.port) || 4096 : 4096;
  const internalFetch = client?._client?.getConfig?.()?.fetch || null;
  const msgRoles = new Map();
  const sessions = new Map();
  const sessionCwd = new Map();

  function getSession(sid) {
    if (!sessions.has(sid)) sessions.set(sid, { lastUserText: "", lastAssistantText: "" });
    return sessions.get(sid);
  }

  function sanitizeDisplayText(value) {
    const raw = String(value || "");
    const cmd = raw.match(/<auto-slash-command>\s*#\s*(\/[^\s#]+)/i)
      || raw.match(/<command-instruction>\s*#\s*(\/[^\s#]+)/i);
    if (cmd) return `${cmd[1]} command`;
    return raw
      .replace(/<auto-slash-command>[\s\S]*?<\/auto-slash-command>/gi, " ")
      .replace(/<command-instruction>[\s\S]*?<\/command-instruction>/gi, " ")
      .replace(/\[Image\s+\d+\]\s*(?:[^\s:]+:[A-Za-z0-9_-]+(?:\s+[A-Za-z0-9_-]+)*)?/gi, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function displayUserText(text) {
    const cleaned = sanitizeDisplayText(text);
    if (cleaned) return cleaned;
    return /\[Image\s+\d+\]/i.test(String(text || "")) ? "Image prompt" : "";
  }

  // Find the matching `opencode attach` terminal so Vibe Island knows
  // which Ghostty (or other terminal) tty to jump back to.
  let attachTerminalCache = { key: "", value: null, at: 0 };
  function findAttachTerminal(cwd) {
    const key = cwd || process.env.PWD || "";
    const now = Date.now();
    if (attachTerminalCache.key === key && now - attachTerminalCache.at < 2000) {
      return attachTerminalCache.value;
    }
    let value = null;
    try {
      const { execFileSync } = require("child_process");
      const output = execFileSync("ps", ["-axo", "pid=,ppid=,tty=,args="], { timeout: 1000 }).toString();
      const lines = output.split(/\n/)
        .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/))
        .filter(Boolean)
        .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), tty: m[3], args: m[4] }))
        .filter((p) => p.tty && p.tty !== "??" && p.tty !== "?" && /opencode\s+attach\s+http:\/\/127\.0\.0\.1:/.test(p.args));
      const exact = key ? lines.filter((p) => p.args.includes(`--dir ${key}`)) : [];
      const pool = exact.length > 0 ? exact : lines;
      const chosen = pool.sort((a, b) => b.pid - a.pid)[0];
      if (chosen) value = { pid: chosen.pid, ppid: chosen.ppid, tty: `/dev/${chosen.tty}` };
    } catch {}
    attachTerminalCache = { key, value, at: now };
    return value;
  }

  const ENV_KEYS = [
    "TERM_PROGRAM", "ITERM_SESSION_ID", "TERM_SESSION_ID",
    "TMUX", "TMUX_PANE", "KITTY_WINDOW_ID", "__CFBundleIdentifier",
    "CMUX_WORKSPACE_ID", "CMUX_SURFACE_ID", "CMUX_SOCKET_PATH",
    "WINDOWSERVER_DISPLAY_UUID",
  ];

  // Walk the process tree to find a real tty. Bun workers have no tty
  // themselves; the parent shell does.
  let detectedTty = null;
  try {
    const { execSync } = require("child_process");
    let walkPid = process.pid;
    for (let i = 0; i < 8; i++) {
      const info = execSync(`ps -o tty=,ppid= -p ${walkPid}`, { timeout: 1000 }).toString().trim();
      const parts = info.split(/\s+/);
      const tty = parts[0], ppid = parseInt(parts[1]);
      if (tty && tty !== "??" && tty !== "?") { detectedTty = `/dev/${tty}`; break; }
      if (!ppid || ppid <= 1) break;
      walkPid = ppid;
    }
  } catch {}

  function collectEnv() {
    const env = {};
    for (const k of ENV_KEYS) { if (process.env[k]) env[k] = process.env[k]; }
    return env;
  }

  // Ghostty / xterm-ghostty tab title via OSC 2.
  const termProg = process.env.TERM_PROGRAM || "";
  const isOsc2Terminal = ["ghostty", "xterm-ghostty"].includes(termProg) && !process.env.TMUX;
  let displayTitle = null;

  function setTabTitle(sessionId, cwd, userText, aiTitle) {
    if (!isOsc2Terminal) return;
    const project = (cwd || process.env.PWD || "session").split("/").pop() || "session";
    const prefix = sessionId.replace("opencode-", "").slice(0, 16);
    if (aiTitle) {
      displayTitle = sanitizeDisplayText(aiTitle).replace(/\n/g, " ").slice(0, 30);
    } else if (!displayTitle && userText) {
      displayTitle = displayUserText(userText).replace(/\n/g, " ").slice(0, 30);
    }
    const title = displayTitle ? `${project} · ${displayTitle} · ${prefix}` : `${project} · ${prefix}`;
    const osc = `\x1b]2;${title}\x07`;
    const titleTty = detectedTty || findAttachTerminal(cwd)?.tty;
    if (titleTty) {
      try { require("fs").writeFileSync(titleTty, osc); } catch {}
    }
  }

  function base(sessionId, extra) {
    const terminal = findAttachTerminal(extra?.cwd);
    const tty = terminal?.tty || detectedTty;
    return {
      session_id: sessionId,
      source: "opencode",
      _source: "opencode",
      pid: terminal?.pid || pid,
      _ppid: terminal?.pid || pid,
      _server_pid: pid,
      _terminal_pid: terminal?.pid,
      _terminal_ppid: terminal?.ppid,
      _env: collectEnv(),
      tty,
      _tty: tty,
      _server_port: serverPort,
      ...extra,
    };
  }

  function mapEvent(ev) {
    const t = ev.type;
    const p = ev.properties || {};

    if (t === "session.created" && p.info) {
      const cwd = p.info.directory || "";
      sessionCwd.set(p.info.id, cwd);
      return base(`opencode-${p.info.id}`, { hook_event_name: "SessionStart", cwd });
    }
    if (t === "session.deleted" && p.info) {
      sessions.delete(p.info.id); sessionCwd.delete(p.info.id);
      return base(`opencode-${p.info.id}`, { hook_event_name: "SessionEnd" });
    }
    if (t === "session.updated" && p.info) {
      if (p.info.directory) sessionCwd.set(p.info.id, p.info.directory);
      if (p.info.time?.archived) {
        sessions.delete(p.info.id); sessionCwd.delete(p.info.id);
        return base(`opencode-${p.info.id}`, { hook_event_name: "SessionEnd" });
      }
      if (p.info.title && !p.info.title.startsWith("New session")) {
        const s = getSession(p.info.id);
        s.pendingTitle = p.info.title;
        setTabTitle(`opencode-${p.info.id}`, sessionCwd.get(p.info.id), null, p.info.title);
      }
      return null;
    }
    if (t === "session.status" && p.sessionID) {
      const sid = `opencode-${p.sessionID}`;
      const s = getSession(p.sessionID);
      const cwd = sessionCwd.get(p.sessionID);
      if (p.status?.type === "idle") {
        const extra = { hook_event_name: "Stop", cwd, last_assistant_message: s.lastAssistantText || undefined };
        if (s.pendingTitle) { extra.codex_title = s.pendingTitle; s.pendingTitle = null; }
        return base(sid, extra);
      }
    }
    if (t === "message.updated" && p.info?.id && p.info?.sessionID) {
      msgRoles.set(p.info.id, { role: p.info.role, sessionID: p.info.sessionID });
      if (msgRoles.size > 200) msgRoles.delete(msgRoles.keys().next().value);
      return null;
    }
    if (t === "message.part.updated" && p.part?.type === "text" && p.part?.messageID) {
      const meta = msgRoles.get(p.part.messageID);
      if (!meta) return null;
      const s = getSession(meta.sessionID);
      const cwd = sessionCwd.get(meta.sessionID);
      const text = p.part.text || "";
      const display = displayUserText(text);
      if (meta.role === "user" && text) {
        s.lastUserText = display || text;
        return base(`opencode-${meta.sessionID}`, { hook_event_name: "UserPromptSubmit", cwd, prompt: display || text });
      }
      if (meta.role === "assistant" && text) s.lastAssistantText = text;
      return null;
    }
    if (t === "message.part.updated" && p.part?.type === "tool" && p.part?.sessionID) {
      const sid = `opencode-${p.part.sessionID}`;
      const st = p.part.state?.status;
      const cwd = sessionCwd.get(p.part.sessionID);
      const toolName = (p.part.tool || "").charAt(0).toUpperCase() + (p.part.tool || "").slice(1);
      if (st === "running" || st === "pending") {
        return base(sid, { hook_event_name: "PreToolUse", cwd, tool_name: toolName, tool_input: p.part.state?.input || {} });
      }
      if (st === "completed" || st === "error") {
        return base(sid, { hook_event_name: "PostToolUse", cwd, tool_name: toolName });
      }
    }
    if (t === "permission.asked" && p.id && p.sessionID) {
      const toolName = (p.permission || "").charAt(0).toUpperCase() + (p.permission || "").slice(1);
      const patterns = p.patterns || [];
      const toolInput = { patterns, metadata: p.metadata };
      if (p.permission === "bash" && patterns.length > 0) toolInput.command = patterns.join(" && ");
      if ((p.permission === "edit" || p.permission === "write") && patterns.length > 0) toolInput.file_path = patterns[0];
      return base(`opencode-${p.sessionID}`, {
        hook_event_name: "PermissionRequest",
        cwd: sessionCwd.get(p.sessionID),
        tool_name: toolName,
        tool_input: toolInput,
        _opencode_request_id: p.id,
      });
    }
    if (t === "permission.replied" && p.sessionID) {
      return base(`opencode-${p.sessionID}`, { hook_event_name: "PostToolUse", cwd: sessionCwd.get(p.sessionID) });
    }
    if (t === "question.asked" && p.id && p.sessionID) {
      const questions = (p.questions || []).map((q) => ({
        question: q.question || "",
        header: q.header || "",
        options: (q.options || []).map((o) => ({ label: o.label, description: o.description })),
        multiSelect: q.multiple || false,
      }));
      return base(`opencode-${p.sessionID}`, {
        hook_event_name: "PermissionRequest",
        cwd: sessionCwd.get(p.sessionID),
        tool_name: "AskUserQuestion",
        tool_input: { questions },
        _opencode_request_id: p.id,
      });
    }
    if ((t === "question.replied" || t === "question.rejected") && p.sessionID) {
      return base(`opencode-${p.sessionID}`, { hook_event_name: "PostToolUse", cwd: sessionCwd.get(p.sessionID) });
    }
    return null;
  }

  return {
    "event": async ({ event }) => {
      const mapped = mapEvent(event);
      if (!mapped) return;
      if (mapped.hook_event_name === "SessionStart") setTabTitle(mapped.session_id, mapped.cwd, null);
      else if (mapped.hook_event_name === "UserPromptSubmit" && mapped.prompt) setTabTitle(mapped.session_id, null, mapped.prompt);

      if (mapped.hook_event_name === "PermissionRequest" && mapped.tool_name === "AskUserQuestion" && internalFetch) {
        const requestId = mapped._opencode_request_id;
        sendAndWaitResponse(mapped).then(async (response) => {
          if (!response) return;
          const answers = response?.hookSpecificOutput?.decision?.updatedInput?.answers;
          if (!answers) return;
          const qs = mapped.tool_input?.questions || [];
          const answerArray = qs.length > 0
            ? qs.map((q) => answers[q.header] ? [answers[q.header]] : []).filter((a) => a.length > 0)
            : Object.values(answers).map((v) => [v]);
          try {
            await internalFetch(new Request(`http://localhost:${serverPort}/question/${requestId}/reply`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ answers: answerArray }),
            }));
          } catch {}
        });
        return;
      }

      if (mapped.hook_event_name === "PermissionRequest" && internalFetch) {
        const requestId = mapped._opencode_request_id;
        sendAndWaitResponse(mapped).then(async (response) => {
          if (!response) return;
          const behavior = response?.hookSpecificOutput?.decision?.behavior;
          const reason = response?.hookSpecificOutput?.decision?.reason;
          if (!behavior) return;
          const reply = behavior === "allow" ? "once" : behavior === "always" ? "always" : "reject";
          try {
            await internalFetch(new Request(`http://localhost:${serverPort}/permission/${requestId}/reply`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ reply, message: reason }),
            }));
          } catch {}
        });
        return;
      }

      await sendToSocket(mapped);
    },

    "shell.env": async (input, output) => {
      for (const v of [
        "TERM_PROGRAM", "ITERM_SESSION_ID", "TERM_SESSION_ID",
        "TMUX", "TMUX_PANE", "KITTY_WINDOW_ID", "__CFBundleIdentifier",
        "CMUX_WORKSPACE_ID", "CMUX_SURFACE_ID", "CMUX_SOCKET_PATH",
      ]) {
        if (process.env[v]) output.env["_VI_" + v] = process.env[v];
      }
    },
  };
};
