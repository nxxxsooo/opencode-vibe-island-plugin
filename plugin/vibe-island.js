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
const BACKFILL_WINDOW_MS = 45 * 60 * 1000;
const MAX_BACKFILL_SESSIONS = 12;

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

  function toVibeSessionId(openCodeSessionId) {
    return openCodeSessionId || "opencode";
  }

  function toOpenCodeSessionId(vibeSessionId) {
    return String(vibeSessionId || "").replace(/^opencode-/, "");
  }

  // Find `opencode attach` terminals so Vibe Island can create one
  // card per OpenCode session instead of collapsing same-cwd windows.
  let attachTerminalCache = { value: [], at: 0 };
  const sessionTerminal = new Map();

  function parseAttachDir(args) {
    const match = String(args || "").match(/(?:^|\s)--dir(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(\S+))/);
    return match ? (match[1] || match[2] || match[3] || "") : "";
  }

  function parseAttachSession(args) {
    const match = String(args || "").match(/(?:^|\s)(?:--session|-s)(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(\S+))/);
    return match ? (match[1] || match[2] || match[3] || "") : "";
  }

  function listAttachTerminals() {
    const now = Date.now();
    if (now - attachTerminalCache.at < 2000) return attachTerminalCache.value;
    let value = [];
    try {
      const { execFileSync } = require("child_process");
      const output = execFileSync("ps", ["-axo", "pid=,ppid=,tty=,args="], { timeout: 1000 }).toString();
      value = output.split(/\n/)
        .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/))
        .filter(Boolean)
        .map((m) => ({
          pid: Number(m[1]),
          ppid: Number(m[2]),
          tty: m[3],
          args: m[4],
          dir: parseAttachDir(m[4]),
          session: parseAttachSession(m[4]),
        }))
        .filter((p) => p.tty && p.tty !== "??" && p.tty !== "?" && /opencode\s+attach\s+https?:\/\/(?:127\.0\.0\.1|localhost):\d+/.test(p.args))
        .sort((a, b) => b.pid - a.pid);
    } catch {}
    attachTerminalCache = { value, at: now };
    return value;
  }

  function terminalsForCwd(cwd) {
    const key = cwd || process.env.PWD || "";
    const terminals = listAttachTerminals();
    if (!key) return terminals;
    const exact = terminals.filter((p) => p.dir === key || p.args.includes(`--dir ${key}`) || p.args.includes(`--dir=${key}`));
    return exact.length > 0 ? exact : terminals;
  }

  function findAttachTerminal(cwd, sessionId) {
    const pool = terminalsForCwd(cwd);
    if (sessionId) {
      const exactSession = pool.find((p) => p.session && (p.session === sessionId || p.session === toOpenCodeSessionId(sessionId)));
      if (exactSession) {
        const value = { pid: exactSession.pid, ppid: exactSession.ppid, tty: `/dev/${exactSession.tty}` };
        sessionTerminal.set(sessionId, value);
        return value;
      }
      const cached = sessionTerminal.get(sessionId);
      if (cached && pool.some((p) => p.pid === cached.pid)) return cached;
      const used = new Set([...sessionTerminal.values()].map((p) => p.pid));
      const chosen = pool.find((p) => !used.has(p.pid)) || pool[0];
      if (chosen) {
        const value = { pid: chosen.pid, ppid: chosen.ppid, tty: `/dev/${chosen.tty}` };
        sessionTerminal.set(sessionId, value);
        return value;
      }
    }
    const fallback = pool[0];
    return fallback ? { pid: fallback.pid, ppid: fallback.ppid, tty: `/dev/${fallback.tty}` } : null;
  }

  function attachCountForCwd(cwd) {
    return terminalsForCwd(cwd).length;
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
    const prefix = String(sessionId).slice(0, 16);
    if (aiTitle) {
      displayTitle = sanitizeDisplayText(aiTitle).replace(/\n/g, " ").slice(0, 30);
    } else if (!displayTitle && userText) {
      displayTitle = displayUserText(userText).replace(/\n/g, " ").slice(0, 30);
    }
    const title = displayTitle ? `${project} · ${displayTitle} · ${prefix}` : `${project} · ${prefix}`;
    const osc = `\x1b]2;${title}\x07`;
    const titleTty = detectedTty || findAttachTerminal(cwd, sessionId)?.tty;
    if (titleTty) {
      try { require("fs").writeFileSync(titleTty, osc); } catch {}
    }
  }

  function base(sessionId, extra) {
    const terminal = findAttachTerminal(extra?.cwd, sessionId);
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

  function unwrapData(response, fallback) {
    if (Array.isArray(response)) return response;
    if (response && Array.isArray(response.data)) return response.data;
    return fallback;
  }

  async function fetchJson(path) {
    const url = `http://localhost:${serverPort}${path}`;
    if (internalFetch) {
      const response = await internalFetch(new Request(url));
      return response.json();
    }
    const response = await fetch(url);
    return response.json();
  }

  async function listSessions() {
    if (client?.session?.list) return unwrapData(await client.session.list(), []);
    return fetchJson("/session");
  }

  async function sessionStatuses() {
    if (client?.session?.status) {
      const response = await client.session.status();
      return response?.data || response || {};
    }
    return fetchJson("/session/status");
  }

  async function sessionMessages(sessionId) {
    if (client?.session?.messages) return unwrapData(await client.session.messages({ path: { id: sessionId } }), []);
    return fetchJson(`/session/${sessionId}/message`);
  }

  function lastUserPrompt(messages) {
    for (const message of [...messages].reverse()) {
      if (message?.info?.role !== "user") continue;
      const text = (message.parts || [])
        .filter((part) => part?.type === "text")
        .map((part) => part.text || "")
        .join("\n");
      const display = displayUserText(text);
      if (display) return display;
    }
    return "";
  }

  let lastBackfillAt = 0;
  async function backfillSessions() {
    const now = Date.now();
    if (now - lastBackfillAt < 30000) return;
    lastBackfillAt = now;
    try {
      const [list, status] = await Promise.all([listSessions(), sessionStatuses()]);
      const activeIds = new Set(Object.entries(status || {})
        .filter(([, value]) => value?.type && value.type !== "idle")
        .map(([id]) => id));
      const candidates = list
        .filter((session) => session?.id && !session.parentID && !session.time?.archived)
        .filter((session) => activeIds.has(session.id) || now - (session.time?.updated || 0) < BACKFILL_WINDOW_MS)
        .sort((a, b) => (b.time?.updated || 0) - (a.time?.updated || 0));
      const perCwd = new Map();
      for (const session of candidates) {
        const cwd = session.directory || process.env.PWD || "";
        const limit = Math.max(1, attachCountForCwd(cwd));
        const group = perCwd.get(cwd) || [];
        if (group.length >= limit) continue;
        group.push(session);
        perCwd.set(cwd, group);
      }
      const selected = [...perCwd.values()].flat().slice(0, MAX_BACKFILL_SESSIONS);
      for (const session of selected) {
        const cwd = session.directory || process.env.PWD || "";
        const sid = toVibeSessionId(session.id);
        sessionCwd.set(session.id, cwd);
        const state = getSession(session.id);
        if (session.title && !session.title.startsWith("New session")) state.pendingTitle = session.title;
        await sendToSocket(base(sid, { hook_event_name: "SessionStart", cwd, codex_title: session.title || undefined }));
        try {
          const prompt = lastUserPrompt(await sessionMessages(session.id));
          if (prompt) await sendToSocket(base(sid, { hook_event_name: "UserPromptSubmit", cwd, prompt }));
        } catch {}
      }
    } catch {}
  }

  function mapEvent(ev) {
    const t = ev.type;
    const p = ev.properties || {};

    if (t === "session.created" && p.info) {
      const cwd = p.info.directory || "";
      sessionCwd.set(p.info.id, cwd);
      return base(toVibeSessionId(p.info.id), { hook_event_name: "SessionStart", cwd });
    }
    if (t === "session.deleted" && p.info) {
      sessions.delete(p.info.id); sessionCwd.delete(p.info.id); sessionTerminal.delete(toVibeSessionId(p.info.id));
      return base(toVibeSessionId(p.info.id), { hook_event_name: "SessionEnd" });
    }
    if (t === "session.updated" && p.info) {
      if (p.info.directory) sessionCwd.set(p.info.id, p.info.directory);
      if (p.info.time?.archived) {
        sessions.delete(p.info.id); sessionCwd.delete(p.info.id); sessionTerminal.delete(toVibeSessionId(p.info.id));
        return base(toVibeSessionId(p.info.id), { hook_event_name: "SessionEnd" });
      }
      if (p.info.title && !p.info.title.startsWith("New session")) {
        const s = getSession(p.info.id);
        s.pendingTitle = p.info.title;
        setTabTitle(toVibeSessionId(p.info.id), sessionCwd.get(p.info.id), null, p.info.title);
      }
      return null;
    }
    if (t === "session.status" && p.sessionID) {
      const sid = toVibeSessionId(p.sessionID);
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
        return base(toVibeSessionId(meta.sessionID), { hook_event_name: "UserPromptSubmit", cwd, prompt: display || text });
      }
      if (meta.role === "assistant" && text) s.lastAssistantText = text;
      return null;
    }
    if (t === "message.part.updated" && p.part?.type === "tool" && p.part?.sessionID) {
      const sid = toVibeSessionId(p.part.sessionID);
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
      return base(toVibeSessionId(p.sessionID), {
        hook_event_name: "PermissionRequest",
        cwd: sessionCwd.get(p.sessionID),
        tool_name: toolName,
        tool_input: toolInput,
        _opencode_request_id: p.id,
      });
    }
    if (t === "permission.replied" && p.sessionID) {
      return base(toVibeSessionId(p.sessionID), { hook_event_name: "PostToolUse", cwd: sessionCwd.get(p.sessionID) });
    }
    if (t === "question.asked" && p.id && p.sessionID) {
      const questions = (p.questions || []).map((q) => ({
        question: q.question || "",
        header: q.header || "",
        options: (q.options || []).map((o) => ({ label: o.label, description: o.description })),
        multiSelect: q.multiple || false,
      }));
      return base(toVibeSessionId(p.sessionID), {
        hook_event_name: "PermissionRequest",
        cwd: sessionCwd.get(p.sessionID),
        tool_name: "AskUserQuestion",
        tool_input: { questions },
        _opencode_request_id: p.id,
      });
    }
    if ((t === "question.replied" || t === "question.rejected") && p.sessionID) {
      return base(toVibeSessionId(p.sessionID), { hook_event_name: "PostToolUse", cwd: sessionCwd.get(p.sessionID) });
    }
    return null;
  }

  setTimeout(() => { backfillSessions(); }, 250);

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

      if (mapped.hook_event_name !== "PermissionRequest") backfillSessions();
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
