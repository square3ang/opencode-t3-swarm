#!/usr/bin/env node
// Swarm Panel server (authentic opencode-swarm / Antigravity `swarm_board` UI)
// + static inline HTML renderer (`html_render`).
// Zero external dependencies; strictly binds loopback 127.0.0.1.

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { readSwarmSnapshot, stopPanelProcess, swarmDirOf } from "../extension/store.js";
import { ALL, MAIN, channelOf, effectiveChannels, mentionsOf } from "./channels.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ASSETS_DIR = path.resolve(__dirname, "..", "assets", "swarm_board");

const STATIC_MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

const FRAME_EXT = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

const VIEW_MAX_BYTES = 64 * 1024;
const RAW_TAIL_BYTES = 64 * 1024;
const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_POSTED_FRAMES = 24;
const DEFAULT_URL_HOSTS = ["docs.google.com"];
const SHOT_RE = /^\s*(?:[-*]\s*)?screenshot:\s*`?(\/[^\s`|]+\.(?:png|jpe?g|webp|gif))`?\s*(?:\|\s*(.+?))?\s*$/gim;

export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatShortAge(iso, nowMs = Date.now()) {
  const sec = Math.max(0, Math.floor((nowMs - Date.parse(iso)) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  return `${Math.floor(min / 60)}h${min % 60}m`;
}

function renderMentionsHtml(text) {
  const escaped = escapeHtml(text);
  return escaped.replace(
    /(^|[\s([{"'])@([a-z0-9][a-z0-9_-]{0,23})(?![a-z0-9_-]|\.[a-z0-9])/gi,
    '$1<span class="mention">@$2</span>',
  );
}

// Static HTML formatted strictly for T3 Code's `html_render` rules (no html/body bg, no vh/height:100%, theme vars).
export function renderStaticPanelHtml(snapshot, { tail = 14 } = {}) {
  const { state, entries, stalled } = snapshot;
  const nowMs = Date.now();
  const members = Object.values(state.roster).filter((m) => m.role !== "coordinator");
  const counts = { working: 0, waiting: 0, stopped: 0, killed: 0 };
  for (const m of members) {
    if (counts[m.state] !== undefined) counts[m.state]++;
  }
  const recent = entries.slice(-tail);

  const memberCards =
    members.length === 0
      ? `<div class="empty">No workers registered yet.</div>`
      : members
          .map(
            (m) => `<div class="card member">
  <div class="row">
    <span class="name">@${escapeHtml(m.name)}</span>
    <span class="badge st-${escapeHtml(m.state)}">${escapeHtml(m.state)}</span>
  </div>
  <div class="meta">${escapeHtml(m.role)} · ${escapeHtml(m.isolation)} · ${escapeHtml(m.model || "inherit")}${
    m.owner && m.owner !== "coordinator" ? ` · helper of @${escapeHtml(m.owner)}` : ""
  }</div>
  <div class="meta mono">${m.branch ? escapeHtml(m.branch) : "no branch"} · ${escapeHtml(formatShortAge(m.updatedAt, nowMs))} ago</div>
</div>`,
          )
          .join("\n");

  const postRows =
    recent.length === 0
      ? `<div class="empty">No board posts yet.</div>`
      : recent
          .map((e) => {
            const author = e.agent || e.from || "coordinator";
            const body = e.text ?? e.body ?? "";
            const ts = (e.time || e.at || "").slice(11, 19);
            return `<div class="post">
  <div class="post-head">
    <span class="mono seq">#${e.seq}</span>
    <span class="from">@${escapeHtml(author)}</span>
    <span class="kind">${escapeHtml(e.kind || "message")}</span>
    <span class="time mono">${escapeHtml(ts)}</span>
  </div>
  <div class="post-body">${renderMentionsHtml(body)}</div>
</div>`;
          })
          .join("\n");

  const stallBanner = stalled.stalled
    ? `<div class="banner-warn">Stall detected (threshold ${stalled.thresholdMinutes}m): ${
        stalled.allWaitingStalled
          ? "all active workers are waiting/stopped"
          : `${stalled.workingStalled.map((w) => `@${escapeHtml(w.name)}`).join(", ")} idle`
      }</div>`
    : "";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: var(--font-sans, system-ui, sans-serif); color: var(--foreground); font-size: 13px; line-height: 1.45; }
  .wrap { display: flex; flex-direction: column; gap: 12px; }
  .head { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 8px; }
  .title { font-size: 15px; font-weight: 600; }
  .mono { font-family: var(--font-mono, ui-monospace, monospace); font-size: 11px; }
  .muted { color: var(--muted-foreground); }
  .pills { display: flex; flex-wrap: wrap; gap: 6px; }
  .pill { padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; background: var(--secondary); color: var(--secondary-foreground, var(--foreground)); }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: var(--radius, 8px); padding: 12px 14px; }
  .goal { font-size: 13px; }
  .banner-warn { background: var(--warning-surface, var(--card)); border: 1px solid var(--warning); color: var(--warning-foreground, var(--warning)); border-radius: var(--radius, 8px); padding: 10px 14px; font-weight: 500; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(210px, 1fr)); gap: 8px; }
  .member { display: flex; flex-direction: column; gap: 4px; }
  .row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .name { font-weight: 600; }
  .meta { font-size: 11px; color: var(--muted-foreground); overflow-wrap: anywhere; }
  .badge { padding: 1px 7px; border-radius: 999px; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.03em; }
  .st-working { background: var(--info); color: var(--info-foreground, #fff); }
  .st-waiting { background: var(--success); color: var(--success-foreground, #fff); }
  .st-stopped { background: var(--warning); color: var(--warning-foreground, #111); }
  .st-killed { background: var(--secondary); color: var(--muted-foreground); text-decoration: line-through; }
  .section-label { font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted-foreground); margin-bottom: 6px; }
  .feed { display: flex; flex-direction: column; gap: 8px; }
  .post { padding: 8px 10px; border-radius: var(--radius, 6px); background: var(--secondary); }
  .post-head { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-bottom: 4px; }
  .seq { color: var(--muted-foreground); }
  .from { font-weight: 600; }
  .kind { font-size: 10px; padding: 1px 6px; border-radius: 4px; border: 1px solid var(--border); color: var(--muted-foreground); }
  .time { margin-left: auto; color: var(--muted-foreground); }
  .post-body { white-space: pre-wrap; overflow-wrap: anywhere; }
  .mention { color: var(--accent-foreground, var(--primary)); background: var(--accent-surface, var(--card)); padding: 0 4px; border-radius: 4px; font-weight: 600; }
  .empty { color: var(--muted-foreground); font-size: 12px; }
</style>
</head>
<body>
<div class="wrap">
  <div class="head">
    <div>
      <span class="title">${escapeHtml(state.title)}</span>
      <span class="mono muted"> · ${escapeHtml(state.swarmId)}</span>
    </div>
    <div class="pills">
      <span class="pill">working ${counts.working}</span>
      <span class="pill">waiting ${counts.waiting}</span>
      <span class="pill">killed ${counts.killed}</span>
      <span class="pill">posts ${entries.length}</span>
    </div>
  </div>
  ${stallBanner}
  <div class="card goal"><span class="section-label">Goal</span><div>${escapeHtml(state.goal)}</div></div>
  <div>
    <div class="section-label">Roster (${members.length})</div>
    <div class="grid">${memberCards}</div>
  </div>
  <div class="card">
    <div class="section-label">Shared Board (last ${recent.length} of ${entries.length})</div>
    <div class="feed">${postRows}</div>
  </div>
</div>
</body>
</html>
`;
}

function readOptionalFile(filePath, maxBytes) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return { size: -1, mtime: 0, text: null, tooLarge: false };
    if (st.size > maxBytes) return { size: st.size, mtime: st.mtimeMs, text: null, tooLarge: true };
    return { size: st.size, mtime: st.mtimeMs, text: fs.readFileSync(filePath, "utf8"), tooLarge: false };
  } catch {
    return { size: -1, mtime: 0, text: null, tooLarge: false };
  }
}

export function readTail(filePath, maxBytes) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size === 0) return "";
    const length = Math.min(st.size, maxBytes);
    const buf = Buffer.alloc(length);
    const fd = fs.openSync(filePath, "r");
    let read = 0;
    try {
      read = fs.readSync(fd, buf, 0, length, st.size - length);
    } finally {
      fs.closeSync(fd);
    }
    const text = buf.subarray(0, read).toString("utf8");
    if (length === st.size) return text;
    const nl = text.indexOf("\n");
    // Only newline is the final terminator: keep the oversized last line rather than return "".
    if (nl < 0 || nl === text.length - 1) return text;
    return text.slice(nl + 1);
  } catch {
    return "";
  }
}

function readViewFiles(dir) {
  const jf = readOptionalFile(path.join(dir, "view.json"), VIEW_MAX_BYTES);
  const hf = readOptionalFile(path.join(dir, "view.html"), VIEW_MAX_BYTES);
  let json = null;
  let jsonError = "";
  if (jf.size >= 0) {
    if (jf.tooLarge) jsonError = "too_large";
    else {
      try {
        const parsed = JSON.parse(jf.text ?? "");
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) json = parsed;
        else jsonError = "invalid";
      } catch {
        jsonError = "invalid";
      }
    }
  }
  let htmlError = "";
  if (hf.tooLarge) htmlError = "too_large";
  else if (hf.size >= 0 && !(hf.text ?? "").trim()) htmlError = "empty";

  return {
    view: {
      exists: jf.size >= 0 || hf.size >= 0,
      dir,
      source: "swarm",
      json,
      jsonMtime: jf.size < 0 ? 0 : jf.mtime,
      jsonError,
      html: htmlError ? null : hf.text,
      htmlKey: hf.size < 0 ? "" : `${dir}|${hf.mtime}:${hf.size}`,
      htmlMtime: hf.size < 0 ? 0 : hf.mtime,
      htmlError,
    },
    rawView: jf.text ?? "",
  };
}

function synthesizePlan(state, entries) {
  const workers = Object.values(state.roster).filter((w) => w.role !== "coordinator");
  const byGroup = new Map();
  const tasks = {};
  for (const w of workers) {
    const groupKey = w.group || w.role || "workers";
    if (!byGroup.has(groupKey)) byGroup.set(groupKey, []);
    byGroup.get(groupKey).push(w.name);
    if (w.briefSummary) {
      tasks[w.name] = w.briefSummary;
    } else {
      const briefPost = entries.find((e) => e.kind === "brief" && (e.mentions || []).includes(w.name));
      if (briefPost) {
        const raw = briefPost.text ?? briefPost.body ?? "";
        const firstLine = String(raw).replace(new RegExp(`^@${w.name}\\b[\\s,:;-]*`, "i"), "").split("\n")[0].trim();
        if (firstLine) tasks[w.name] = firstLine.slice(0, 120);
      }
    }
  }
  const threads = [...byGroup.entries()].map(([grp, names], i) => ({
    id: `t${i}`,
    title: grp.charAt(0).toUpperCase() + grp.slice(1),
    goal: "",
    tasks: names,
  }));
  return { goal: state.goal, threads, tasks };
}

function extractFrames(entries) {
  const out = new Map();
  for (const e of entries) {
    const author = e.agent || e.from || "";
    if (author === "coordinator") continue;
    const text = String(e.text ?? e.body ?? "");
    for (const g of text.matchAll(SHOT_RE)) {
      out.delete(g[1]);
      out.set(g[1], { path: g[1], seq: Number(e.seq) || 0, caption: String(g[2] || "").slice(0, 80) });
    }
  }
  return [...out.values()].slice(-MAX_POSTED_FRAMES);
}

// Build the exact `/api/swarm` payload consumed by `assets/swarm_board/app.js` and `hive.js`.
export function buildSwarmApiPayload(swarmId, { stallMinutes = 10 } = {}) {
  const snap = readSwarmSnapshot(swarmId, { stallMinutes });
  const { dir, state, entries, stalled, channels, unreadByMember } = snap;
  const hasCoord = Boolean(state.roster.coordinator);
  const rosterList = hasCoord
    ? Object.values(state.roster)
    : [
        {
          name: "coordinator",
          role: "coordinator",
          state: Object.values(state.roster).some((w) => w.state === "working") ? "waiting" : "working",
          threadId: state.coordinatorThreadId || "",
          model: "",
          isolation: "shared",
          workspaceMode: "inherit",
          branch: "",
          steps: 0,
          activity: "",
          activityKind: "",
          lastReadSeq: 0,
          channels: [ALL],
          updatedAt: state.updatedAt,
        },
        ...Object.values(state.roster),
      ];

  const names = rosterList.map((m) => m.name);
  const postStats = new Map();
  const edgeMap = new Map();

  const messages = entries.map((e) => {
    const seq = Number(e.seq) || 0;
    const agent = String(e.agent || e.from || "coordinator");
    const text = String(e.text ?? e.body ?? "");
    const time = e.time || e.at || "";
    const ts = Date.parse(time) || null;
    const chan = channelOf(e);
    const control = e.control || null;

    if (control) {
      return { seq, agent, author: agent, text, time, ts, mentions: [], all: false, isAll: false, channel: chan, control };
    }

    const { mentions, all } = mentionsOf(text, names);
    const chanMentions = Array.isArray(e.channel_mentions) ? e.channel_mentions : [];
    const viaChannel = chanMentions.length
      ? rosterList
          .filter((m) => {
            if (m.name === agent || mentions.includes(m.name)) return false;
            const eff = effectiveChannels(m.role, m.channels, m.name);
            return eff.includes(ALL) || chanMentions.some((c) => eff.includes(c));
          })
          .map((m) => m.name)
      : [];

    const cur = postStats.get(agent) || { posts: 0, lastPostSeq: 0, lastPostTime: "", lastPostTs: null };
    postStats.set(agent, { posts: cur.posts + 1, lastPostSeq: seq, lastPostTime: time, lastPostTs: ts });

    const direct = new Set([...mentions, ...viaChannel]);
    const targets = new Set(all ? names : mentions);
    for (const n of direct) targets.add(n);
    targets.delete(agent);
    for (const to of targets) {
      const key = `${agent}\0${to}`;
      const edge = edgeMap.get(key) || { from: agent, to, count: 0, direct: 0, viaAll: 0 };
      edge.count += 1;
      if (direct.has(to)) edge.direct += 1;
      else edge.viaAll += 1;
      edgeMap.set(key, edge);
    }

    return {
      seq,
      ...(chan !== MAIN ? { channel: chan } : {}),
      agent,
      author: agent,
      mentions,
      ...(chanMentions.length ? { channel_mentions: chanMentions, via_channel: viaChannel } : {}),
      all,
      isAll: all,
      text,
      time,
      ts,
    };
  });

  const head = entries.length ? Number(entries[entries.length - 1].seq) || entries.length : 0;

  const members = rosterList
    .map((m) => {
      const st = postStats.get(m.name) || { posts: 0, lastPostSeq: 0, lastPostTime: "", lastPostTs: null };
      const status = m.state === "stopped" ? "waiting" : m.state;
      const role = m.role === "coordinator" || m.role === "monitor" || m.role === "narrator" || m.role === "verifier" ? m.role : "worker";
      const effChans = channels.length ? effectiveChannels(role, m.channels, m.name) : undefined;
      const failure = m.lastError
        ? { kind: m.pausedQuota ? "quota" : "error", text: m.lastError }
        : null;
      return {
        name: m.name,
        role,
        addedBy: m.owner || "coordinator",
        status,
        state: m.state,
        killed: m.state === "killed",
        conversation_id: m.conversationId || m.threadId || "",
        runtime: m.runtime || "opencode",
        model: m.model || "",
        workspace_mode: m.workspaceMode || (m.isolation === "worktree" ? "share" : "inherit"),
        workspace: m.directory || m.branch || "",
        wake_mode: m.wakeMode || "mentions",
        wait_since: Number(m.waitSince) || 0,
        last_read_seq: Number(m.lastReadSeq) || 0,
        unread: unreadByMember[m.name] ?? Math.max(0, head - (Number(m.lastReadSeq) || 0)),
        steps: m.steps || st.posts,
        activity: m.activity || (m.branch ? `${m.role} · ${m.branch}` : ""),
        activityKind: m.activityKind || (m.state === "working" ? "tool" : ""),
        narrator: role === "narrator",
        roleWorker: role === "monitor" || role === "narrator",
        failure,
        pausedQuota: Boolean(m.pausedQuota),
        lastError: m.lastError || "",
        transcriptMtime: Date.parse(m.updatedAt) || 0,
        ...(effChans ? { channels: effChans } : {}),
        ...st,
      };
    })
    .sort((a, b) => (a.role === "coordinator" ? 0 : 1) - (b.role === "coordinator" ? 0 : 1) || a.name.localeCompare(b.name));

  const { view, rawView } = readViewFiles(dir);
  const pf = readOptionalFile(path.join(dir, "plan.json"), VIEW_MAX_BYTES);
  let plan = null;
  if (pf.size >= 0 && !pf.tooLarge) {
    try {
      const parsed = JSON.parse(pf.text ?? "");
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) plan = parsed;
    } catch {}
  }
  if (!plan) plan = synthesizePlan(state, entries);

  const systemAttention = [];
  for (const m of members) {
    if (m.killed || m.role === "coordinator" || m.roleWorker) continue;
    if (m.failure) {
      systemAttention.push({
        id: `sys-${m.name}-${m.failure.kind}`,
        kind: m.failure.kind,
        member: m.name,
        conversation_id: m.conversation_id,
        text: `${m.name}: last step failed (${m.failure.kind})`,
        detail: m.failure.text,
      });
    }
  }
  for (const w of stalled.workingStalled) {
    if (systemAttention.some((a) => a.member === w.name)) continue;
    systemAttention.push({
      id: `sys-${w.name}-stuck`,
      kind: "stuck",
      member: w.name,
      conversation_id: members.find(m => m.name === w.name)?.conversation_id || w.threadId,
      text: `${w.name}: no progress, and not waiting on the board`,
      detail: "",
      since: Date.now() - w.idleMs,
    });
  }

  const frames = extractFrames(entries);
  const membersRawFile = readOptionalFile(path.join(dir, "members.json"), RAW_TAIL_BYTES);

  const payload = {
    conversationId: state.swarmId,
    swarm: state.swarmId,
    id: state.swarmId,
    member: "coordinator",
    title: state.title,
    objective: state.goal,
    status: state.status || "running",
    head,
    members,
    messages,
    ...(channels.length ? { channels } : {}),
    edges: [...edgeMap.values()],
    narrator: null,
    narratorState: "absent",
    view,
    plan,
    ...(frames.length ? { frames } : {}),
    builtinOverview: true,
    graphTab: true,
    rawTab: true,
    allowedFiles: {},
    urlHosts: DEFAULT_URL_HOSTS,
    systemAttention,
    dir,
    raw: {
      members: membersRawFile.text || JSON.stringify({ title: state.title, members: state.roster }, null, 2),
      board: readTail(path.join(dir, "board.jsonl"), RAW_TAIL_BYTES),
      view: rawView,
    },
  };

  const etag = crypto.createHash("sha1").update(JSON.stringify(payload)).digest("hex").slice(0, 12);
  return { ...payload, etag };
}

function buildPreloadJs(swarmId) {
  return `(() => {
  const root = document.documentElement;
  const applyTheme = () => {
    const isLight = window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches;
    root.dataset.theme = isLight ? 'light' : 'dark';
    root.style.colorScheme = isLight ? 'light' : 'dark';
    if (isLight) {
      root.style.setProperty('--background', '#f8f8f7');
      root.style.setProperty('--foreground', '#0b0b0b');
      root.style.setProperty('--secondary-foreground', '#52514e');
      root.style.setProperty('--card', '#ffffff');
      root.style.setProperty('--secondary', '#f1f1ef');
      root.style.setProperty('--muted', '#f4f4f2');
      root.style.setProperty('--border', '#e7e6e2');
      root.style.setProperty('--card-border', '#e7e6e2');
      root.style.setProperty('--primary', '#2a78d6');
      root.style.setProperty('--muted-foreground', '#8a8984');
      root.style.setProperty('--sw-success', '#0ca30c');
      root.style.setProperty('--sw-warning', '#d99a0b');
      root.style.setProperty('--sw-error', '#d03b3b');
    } else {
      root.style.setProperty('--background', '#141413');
      root.style.setProperty('--foreground', '#ededec');
      root.style.setProperty('--secondary-foreground', '#b5b4b0');
      root.style.setProperty('--card', '#1d1d1c');
      root.style.setProperty('--secondary', '#262625');
      root.style.setProperty('--muted', '#1a1a19');
      root.style.setProperty('--border', '#2f2f2d');
      root.style.setProperty('--card-border', '#2f2f2d');
      root.style.setProperty('--primary', '#4a90e2');
      root.style.setProperty('--muted-foreground', '#8a8984');
      root.style.setProperty('--sw-success', '#2cc28c');
      root.style.setProperty('--sw-warning', '#f0b429');
      root.style.setProperty('--sw-error', '#e05252');
    }
  };
  applyTheme();
  if (window.matchMedia) {
    window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', applyTheme);
  }
  window.sidecar = window.sidecar || {
    conversationId: ${JSON.stringify(swarmId)},
    ui: {
      toggleConversation() {},
      toggleAuxPane() {},
    },
  };
})();
`;
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
  });
  res.end(JSON.stringify(data));
}

export function createPanelServer(swarmId, { stallMinutes = 10, onActivity } = {}) {
  readSwarmSnapshot(swarmId, { stallMinutes });
  const preloadJs = buildPreloadJs(swarmId);

  return http.createServer((req, res) => {
    let url;
    try {
      url = new URL(req.url || "/", "http://127.0.0.1");
    } catch {
      res.writeHead(400).end();
      return;
    }

    onActivity?.();
    if (req.method === "GET" && url.pathname === "/health") {
      res.writeHead(200, {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Swarm-Id": swarmId,
      });
      res.end(`ok ${swarmId}\n`);
      return;
    }

    if (req.method === "GET" && url.pathname === "/preload.js") {
      res.writeHead(200, {
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      });
      res.end(preloadJs);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/swarm") {
      try {
        const payload = buildSwarmApiPayload(swarmId, { stallMinutes });
        const reqEtag = url.searchParams.get("etag") || "";
        if (reqEtag && reqEtag === payload.etag) {
          return sendJson(res, 200, {
            conversationId: payload.conversationId,
            swarm: payload.swarm,
            member: payload.member,
            unchanged: true,
            etag: payload.etag,
          });
        }
        return sendJson(res, 200, payload);
      } catch (err) {
        return sendJson(res, 404, { swarm: null, error: err instanceof Error ? err.message : String(err) });
      }
    }

    if (req.method === "GET" && url.pathname === "/api/frame") {
      const target = url.searchParams.get("path") || "";
      if (!target || !path.isAbsolute(target) || /[%\0\\]/.test(target) || target.split("/").some((s) => s === "." || s === "..")) {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      try {
        const payload = buildSwarmApiPayload(swarmId, { stallMinutes });
        const listed = Array.isArray(payload.frames) && payload.frames.some((f) => f.path === target);
        const mime = FRAME_EXT[path.extname(target).toLowerCase()];
        if (!listed || !mime || !fs.existsSync(target)) {
          res.writeHead(404);
          res.end("not found");
          return;
        }
        const st = fs.statSync(target);
        if (!st.isFile() || st.size > MAX_FRAME_BYTES) {
          res.writeHead(404);
          res.end("not found");
          return;
        }
        res.writeHead(200, { "Content-Type": mime, "Cache-Control": "private, max-age=3600", "Referrer-Policy": "no-referrer" });
        fs.createReadStream(target).on("error", () => res.destroy()).pipe(res);
      } catch {
        res.writeHead(404);
        res.end("not found");
      }
      return;
    }

    if (req.method === "GET") {
      const relPath = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/, "");
      const safeRel = path.normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, "");
      const filePath = path.join(ASSETS_DIR, safeRel);
      if (filePath.startsWith(ASSETS_DIR + path.sep) && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
        const ext = path.extname(filePath).toLowerCase();
        const mime =
          safeRel === "narrator_bootstrap.js"
            ? "text/plain; charset=utf-8"
            : STATIC_MIME[ext] || "application/octet-stream";
        res.writeHead(200, {
          "Content-Type": mime,
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
        });
        fs.createReadStream(filePath).on("error", () => res.destroy()).pipe(res);
        return;
      }
    }

    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("not found\n");
  });
}

function parseFlags(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help" || a === "--json" || a === "--reuse") {
      flags[a === "-h" ? "--help" : a] = true;
    } else if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq !== -1) flags[a.slice(0, eq)] = a.slice(eq + 1);
      else {
        if (i + 1 >= argv.length) throw new Error(`missing value for ${a}`);
        flags[a] = argv[++i];
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

function writeFileAtomic(filePath, text) {
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, text, "utf8");
  fs.renameSync(tmp, filePath);
}

async function acquirePanelLock(dir, timeoutMs = 6000) {
  const lockDir = path.join(dir, ".panel.lock");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      fs.mkdirSync(lockDir);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        fs.rmSync(lockDir, { recursive: true, force: true });
      };
    } catch (err) {
      if (err && err.code === "EEXIST") {
        try {
          const st = fs.statSync(lockDir);
          if (Date.now() - st.mtimeMs > 10_000) {
            fs.rmSync(lockDir, { recursive: true, force: true });
            continue;
          }
        } catch {
          continue;
        }
        await new Promise((r) => setTimeout(r, 25));
        continue;
      }
      throw err;
    }
  }
  throw new Error(`timed out waiting for panel lock at ${lockDir}`);
}

async function probeHealthyPanel(dir, swarmId) {
  const portPath = path.join(dir, "panel.port");
  const pidPath = path.join(dir, "panel.pid");
  if (!fs.existsSync(portPath)) return null;
  const port = Number(fs.readFileSync(portPath, "utf8").trim());
  if (!Number.isInteger(port) || port <= 0) return null;
  const pid = fs.existsSync(pidPath) ? Number(fs.readFileSync(pidPath, "utf8").trim()) : 0;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(800), redirect: "error" });
    if (res.ok && res.headers.get("x-swarm-id") === swarmId) {
      return { port, pid: Number.isInteger(pid) && pid > 0 ? pid : 0 };
    }
  } catch {
    // Stale panel.port; caller will start a fresh server.
  }
  return null;
}

async function waitForProcessExit(pid, timeoutMs = 500) {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if (err && err.code === "ESRCH") return;
      return;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function cmdServe(swarmId, flags) {
  const dir = swarmDirOf(swarmId);
  const port = flags["--port"] !== undefined ? Number(flags["--port"]) : 0;
  const stallMinutes = flags["--minutes"] !== undefined ? Number(flags["--minutes"]) : 10;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`invalid --port "${flags["--port"]}"`);
  }

  // Detached panel must not crash on EPIPE after parent closes startup pipe.
  process.stdout.on("error", () => {});
  process.stderr.on("error", () => {});

  const pidPath = path.join(dir, "panel.pid");
  const portPath = path.join(dir, "panel.port");
  const statePath = path.join(dir, "state.json");
  const lastPortPath = path.join(dir, "panel.last-port");

  const releaseLock = await acquirePanelLock(dir);
  try {
    if (JSON.parse(fs.readFileSync(statePath, "utf8")).status !== "running") {
      throw new Error("Swarm is no longer running.");
    }
    if (flags["--reuse"]) {
      const existing = await probeHealthyPanel(dir, swarmId);
      if (existing) {
        releaseLock();
        const url = `http://127.0.0.1:${existing.port}/`;
        if (flags["--json"]) {
          process.stdout.write(
            `${JSON.stringify({ swarmId, port: existing.port, url, pid: existing.pid, reused: true })}\n`,
          );
        } else {
          process.stdout.write(`PORT=${existing.port}\nURL=${url}\nPID=${existing.pid}\nREUSED=true\n`);
        }
        return;
      }
    }

    let preferred = port;
    if (flags["--reuse"]) {
      // A dead server's PID may already belong to another process.
      const previous = fs.existsSync(lastPortPath) ? lastPortPath : portPath;
      if (!port && fs.existsSync(previous)) {
        const saved = Number(fs.readFileSync(previous, "utf8"));
        if (Number.isInteger(saved) && saved > 0 && saved <= 65535) preferred = saved;
      }
    } else {
      const oldPid = fs.existsSync(pidPath) ? Number(fs.readFileSync(pidPath, "utf8").trim()) : 0;
      stopPanelProcess(dir);
      if (oldPid) await waitForProcessExit(oldPid, 500);
    }

    let lastRequestAt = Date.now();
    const server = createPanelServer(swarmId, {
      stallMinutes,
      onActivity: () => {
        lastRequestAt = Date.now();
      },
    });

    const listen = (requested) => new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(requested, "127.0.0.1", () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    try {
      await listen(preferred);
    } catch (error) {
      if (preferred === port || error.code !== "EADDRINUSE") throw error;
      await listen(0);
    }

    const addr = server.address();
    const boundPort = typeof addr === "object" && addr ? addr.port : port;
    writeFileAtomic(pidPath, `${process.pid}\n`);
    writeFileAtomic(portPath, `${boundPort}\n`);
    writeFileAtomic(lastPortPath, `${boundPort}\n`);
    releaseLock();

    let shuttingDown = false;
    let watchdog = null;
    const shutdown = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      if (watchdog) clearInterval(watchdog);
      // Only remove pid/port files if we are still the active panel for this swarm.
      try {
        if (fs.existsSync(pidPath) && fs.readFileSync(pidPath, "utf8").trim() === String(process.pid)) {
          fs.rmSync(pidPath, { force: true });
          fs.rmSync(portPath, { force: true });
        }
      } catch {}
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 1000).unref();
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);

    // Self-exit if swarm is cleaned up, superseded by another panel, completed, or abandoned.
    const watchdogMs = Math.max(50, Number(process.env.T3_SWARM_PANEL_WATCHDOG_MS) || 10_000);
    const idleTimeoutMs = Math.max(1000, Number(process.env.T3_SWARM_PANEL_IDLE_MS) || 30 * 60_000);
    let readFailures = 0;
    watchdog = setInterval(() => {
      try {
        if (!fs.existsSync(statePath) || !fs.existsSync(pidPath)) {
          shutdown();
          return;
        }
        if (fs.readFileSync(pidPath, "utf8").trim() !== String(process.pid)) {
          shutdown();
          return;
        }
        const st = fs.statSync(statePath);
        const now = Date.now();
        if (now - Math.max(lastRequestAt, st.mtimeMs) > idleTimeoutMs) {
          shutdown();
          return;
        }
        const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
        readFailures = 0;
        if (state?.status !== "running") {
          shutdown();
        }
      } catch {
        if (++readFailures >= 3) shutdown();
      }
    }, watchdogMs);
    watchdog.unref();

    const url = `http://127.0.0.1:${boundPort}/`;
    if (flags["--json"]) {
      process.stdout.write(`${JSON.stringify({ swarmId, port: boundPort, url, pid: process.pid, reused: false })}\n`);
    } else {
      process.stdout.write(`PORT=${boundPort}\nURL=${url}\nPID=${process.pid}\n`);
    }
  } catch (err) {
    releaseLock();
    throw err;
  }
}

function cmdStop(swarmId, flags) {
  const dir = swarmDirOf(swarmId);
  const stopped = stopPanelProcess(dir);
  if (flags["--json"]) {
    process.stdout.write(`${JSON.stringify({ swarmId, stopped })}\n`);
  } else {
    process.stdout.write(stopped ? `Stopped panel for ${swarmId}\n` : `No running panel for ${swarmId}\n`);
  }
}

function cmdRender(swarmId, flags) {
  const tail = flags["--tail"] !== undefined ? Number(flags["--tail"]) : 14;
  const stallMinutes = flags["--minutes"] !== undefined ? Number(flags["--minutes"]) : 10;
  const snap = readSwarmSnapshot(swarmId, { stallMinutes });
  const html = renderStaticPanelHtml(snap, { tail });
  if (flags["--out"]) {
    const outPath = path.resolve(flags["--out"]);
    fs.writeFileSync(outPath, html, "utf8");
    process.stdout.write(`${outPath}\n`);
  } else {
    process.stdout.write(html);
  }
}

async function main(argv = process.argv.slice(2)) {
  const { positional, flags } = parseFlags(argv);
  const [cmd, swarmId] = positional;
  if (!cmd || flags["--help"]) {
    process.stdout.write(`t3-swarm panel CLI (authentic swarm_board UI + inline html_render snapshot)

Usage:
  panel.mjs serve <swarmId> [--port 0] [--minutes 10] [--reuse] [--json]
  panel.mjs stop <swarmId> [--json]
  panel.mjs render <swarmId> [--out /tmp/swarm-panel.html] [--tail 14] [--minutes 10]
`);
    return;
  }
  if (!swarmId) throw new Error("swarmId is required");
  if (cmd === "serve") await cmdServe(swarmId, flags);
  else if (cmd === "stop") cmdStop(swarmId, flags);
  else if (cmd === "render") cmdRender(swarmId, flags);
  else throw new Error(`unknown command "${cmd}"`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    process.stderr.write(`error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
