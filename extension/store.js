// Atomic, directory-locked Swarm Board store shared by the OpenCode plugin,
// CLI tools, and the live `swarm_board` panel server.
// Zero external dependencies; safe for concurrent coordinator + multi-worker access.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findGlobConflicts, validateAddRequest } from "./policy.js";

import {
  ALL,
  MAIN,
  channelMentions,
  channelOf,
  channelRegistry,
  effectiveChannels,
  memberView,
  mentionsOf,
  visibleUnread,
} from "../scripts/channels.mjs";

const VALID_SWARM_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const VALID_WORKER_NAME = /^[a-z0-9][a-z0-9_-]{0,23}$/;
const VALID_CHANNEL_NAME = /^[a-z][a-z0-9-]{0,23}$/;
const RESERVED_CHANNELS = new Set(["main", "all", "here"]);
const VALID_STATES = new Set(["working", "waiting", "stopped", "killed"]);

const STALE_LOCK_MS = 10_000;
const LOCK_MAX_ATTEMPTS = 120;
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

export function getSwarmRoot() {
  return process.env.T3_SWARM_ROOT || path.join(os.homedir(), ".local", "state", "opencode-t3-swarm");
}

function nowIso() {
  return new Date().toISOString();
}

export function validateSwarmId(id) {
  if (!id || !VALID_SWARM_ID.test(id)) {
    throw new Error(`invalid swarmId "${id ?? ""}"`);
  }
  return id;
}

export function validateMemberName(name, role) {
  const n = String(name || "").trim().toLowerCase();
  if (!n || !VALID_WORKER_NAME.test(n) || n === "all" || n === "coordinator" || n.startsWith("coordinator-")) {
    throw new Error(
      `invalid worker name "${name ?? ""}" (must be lowercase [a-z0-9][a-z0-9_-]{0,23}, not all/coordinator/coordinator-*)`,
    );
  }
  // Reserved role-shaped names: only that role may use them (verifier PASS / monitor trust keys off names in legacy rows).
  if (role && role !== "verifier" && /^verifier(-\d+)?$/.test(n)) {
    throw new Error(`invalid worker name "${n}": verifier/verifier-N is reserved for role verifier (got role ${role})`);
  }
  if (role && role !== "monitor" && /^monitor(-\d+)?$/.test(n)) {
    throw new Error(`invalid worker name "${n}": monitor/monitor-N is reserved for role monitor (got role ${role})`);
  }
  return n;
}

export function validateChannelName(name) {
  const c = String(name || "").trim().toLowerCase().replace(/^#/, "");
  if (!c || !VALID_CHANNEL_NAME.test(c) || RESERVED_CHANNELS.has(c)) {
    throw new Error(`invalid channel name "${name ?? ""}" (must be [a-z][a-z0-9-]{0,23}, not main/all/here)`);
  }
  return c;
}

export function swarmDirOf(swarmId) {
  validateSwarmId(swarmId);
  return path.join(getSwarmRoot(), swarmId);
}

function withDirLock(dir, fn) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockDir = path.join(dir, ".lock");
  let acquired = false;
  for (let attempt = 0; attempt < LOCK_MAX_ATTEMPTS; attempt++) {
    try {
      fs.mkdirSync(lockDir);
      acquired = true;
      break;
    } catch (err) {
      if (err && err.code === "EEXIST") {
        try {
          const st = fs.statSync(lockDir);
          if (Date.now() - st.mtimeMs > STALE_LOCK_MS) {
            fs.rmSync(lockDir, { recursive: true, force: true });
            continue;
          }
        } catch {
          continue;
        }
        Atomics.wait(SLEEP_BUF, 0, 0, 15 + Math.floor(Math.random() * 25));
        continue;
      }
      throw err;
    }
  }
  if (!acquired) throw new Error(`timed out waiting for lock at ${lockDir}`);
  try {
    return fn();
  } finally {
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
}

function writeJsonAtomic(filePath, data) {
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, filePath);
}

function readStateUnlocked(dir) {
  const statePath = path.join(dir, "state.json");
  if (!fs.existsSync(statePath)) throw new Error(`swarm not found at ${dir}`);
  return JSON.parse(fs.readFileSync(statePath, "utf8"));
}

function readBoardEntriesUnlocked(dir) {
  const p = path.join(dir, "board.jsonl");
  if (!fs.existsSync(p)) return [];
  const raw = fs.readFileSync(p, "utf8");
  if (!raw.trim()) return [];
  const out = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // Ignore partial line while flushing.
    }
  }
  return out;
}

function writeMirrorsUnlocked(dir, state) {
  // Keep `members.json` and `plan.json` mirrored so `swarm_board` Raw & Overview tabs stay in sync.
  const membersObj = {};
  for (const [name, m] of Object.entries(state.roster)) {
    membersObj[name] = {
      conversation_id: m.conversationId || m.threadId || "",
      runtime: m.runtime || "opencode",
      model: m.model || "",
      role: m.role,
      workspace_mode: m.workspaceMode || (m.isolation === "worktree" ? "share" : "inherit"),
      workspace: m.directory || m.branch || "",
      wake_mode: m.wakeMode || "mentions",
      wait_since: m.waitSince || 0,
      last_read_seq: m.lastReadSeq || 0,
      killed: m.state === "killed",
      channels: m.channels || null,
    };
  }
  writeJsonAtomic(path.join(dir, "members.json"), { title: state.title, members: membersObj });

  if (state.plan) {
    const tasksMap = {};
    const groupMap = new Map();
    for (const u of state.plan.units || []) {
      const key = u.owner || "unassigned";
      if (!groupMap.has(key)) groupMap.set(key, []);
      groupMap.get(key).push(u.label);
      if (u.owner) {
        tasksMap[u.owner] = tasksMap[u.owner] ? `${tasksMap[u.owner]}; ${u.label}` : u.label;
      }
    }
    const threads = [];
    const byGroup = new Map();
    for (const m of Object.values(state.roster)) {
      if (m.role === "coordinator" || m.role === "monitor" || m.role === "narrator") continue;
      const g = m.group || m.role || "workers";
      if (!byGroup.has(g)) byGroup.set(g, []);
      byGroup.get(g).push(m.name);
      if (!tasksMap[m.name] && m.briefSummary) tasksMap[m.name] = m.briefSummary;
    }
    let idx = 0;
    for (const [gName, workerNames] of byGroup.entries()) {
      threads.push({
        id: `t${idx++}`,
        title: gName.charAt(0).toUpperCase() + gName.slice(1),
        goal: "",
        tasks: workerNames,
      });
    }
    writeJsonAtomic(path.join(dir, "plan.json"), {
      goal: state.plan.goal || state.goal,
      threads,
      tasks: tasksMap,
    });
  }
}

function indexThreadMapping(threadId, swarmId, memberName) {
  if (!threadId) return;
  const root = getSwarmRoot();
  withDirLock(root, () => {
    const idxPath = path.join(root, "threads.json");
    let map = {};
    if (fs.existsSync(idxPath)) {
      try {
        map = JSON.parse(fs.readFileSync(idxPath, "utf8")) || {};
      } catch {
        map = {};
      }
    }
    map[threadId] = { swarmId, memberName, updatedAt: nowIso() };
    writeJsonAtomic(idxPath, map);
  });
}

function removeSwarmFromIndex(swarmId) {
  const root = getSwarmRoot();
  const idxPath = path.join(root, "threads.json");
  if (!fs.existsSync(idxPath)) return;
  withDirLock(root, () => {
    if (!fs.existsSync(idxPath)) return;
    let map = {};
    try {
      map = JSON.parse(fs.readFileSync(idxPath, "utf8")) || {};
    } catch {
      return;
    }
    let changed = false;
    for (const [tid, rec] of Object.entries(map)) {
      if (rec?.swarmId === swarmId) {
        delete map[tid];
        changed = true;
      }
    }
    if (changed) writeJsonAtomic(idxPath, map);
  });
}

// T3 names each OpenCode MCP namespace after the SHA-256 prefix of its thread ID.
export function delegatedThreadFor(permissions = []) {
  const rules = permissions.filter(r => r.effect === "allow" && /^t3-code-[a-f0-9]{16}_\*$/.test(r.action));
  if (rules.length > 1) throw new Error("Ambiguous T3 thread permissions.");
  const [rule] = rules;
  if (!rule) return;
  const index = path.join(getSwarmRoot(), "threads.json");
  if (!fs.existsSync(index)) return;
  return Object.keys(JSON.parse(fs.readFileSync(index, "utf8"))).find(id =>
    id.startsWith("thread:delegated-task:") && crypto.createHash("sha256").update(id).digest("hex").slice(0, 16) === rule.action.slice(8, 24));
}

export function findMemberByThreadId(threadId) {
  if (!threadId) return null;
  const idxPath = path.join(getSwarmRoot(), "threads.json");
  if (!fs.existsSync(idxPath)) return null;
  try {
    const map = JSON.parse(fs.readFileSync(idxPath, "utf8")) || {};
    const hit = map[threadId];
    if (!hit?.swarmId || !hit?.memberName) return null;
    const dir = swarmDirOf(hit.swarmId);
    if (!fs.existsSync(path.join(dir, "state.json"))) return null;
    const state = readStateUnlocked(dir);
    const member = state.roster[hit.memberName];
    if (!member || member.threadId !== threadId || state.status !== "running") return null;
    return { swarmId: hit.swarmId, state, member };
  } catch {
    return null;
  }
}

function slugify(text) {
  const base = String(text || "swarm")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 28);
  return base || "swarm";
}

export function createSwarm({ id, title, goal = "", coordinatorThreadId = "", coordinatorModel = "", coordinatorRuntime = "opencode", autoVerifier = true }) {
  const swarmId = id ? validateSwarmId(id) : `${slugify(title || goal || "swarm")}-${crypto.randomBytes(3).toString("hex")}`;
  const dir = swarmDirOf(swarmId);
  const at = nowIso();
  const state = withDirLock(dir, () => {
    if (fs.existsSync(path.join(dir, "state.json"))) {
      return readStateUnlocked(dir);
    }
    const s = {
      version: 2,
      swarmId,
      title: title || goal.slice(0, 60) || swarmId,
      goal: goal || title || "",
      status: "running",
      autoVerifier,
      coordinatorThreadId: coordinatorThreadId || "",
      createdAt: at,
      updatedAt: at,
      nextSeq: 1,
      lastMonitorNudgeSeq: 0,
      monitorNudgeCount: 0,
      plan: goal ? { goal, units: [] } : null,
      channels: {
        main: { name: "main", topic: "Shared board", createdBy: "coordinator", archived: false },
      },
      roster: {
        coordinator: {
          name: "coordinator",
          role: "coordinator",
          runtime: coordinatorRuntime,
          owner: "coordinator",
          isolation: "shared",
          workspaceMode: "inherit",
          model: coordinatorModel || "",
          threadId: coordinatorThreadId || "",
          taskId: "",
          state: "working",
          trackStatus: "done",
          wakeMode: "mentions",
          waitSince: 0,
          lastReadSeq: 0,
          lastPostSeq: 0,
          lastWakeSeq: 0,
          branch: "",
          group: "coordinator",
          briefSummary: "",
          allowHelpers: true,
          channels: [ALL],
          ownedGlobs: [],
          steps: 0,
          activity: "",
          activityKind: "",
          lastError: "",
          pausedQuota: false,
          createdAt: at,
          updatedAt: at,
        },
      },
    };
    writeJsonAtomic(path.join(dir, "state.json"), s);
    fs.writeFileSync(path.join(dir, "board.jsonl"), "", "utf8");
    writeMirrorsUnlocked(dir, s);
    return s;
  });
  if (coordinatorThreadId) indexThreadMapping(coordinatorThreadId, swarmId, "coordinator");
  return state;
}

export function getSwarm(swarmId) {
  const dir = swarmDirOf(swarmId);
  return readStateUnlocked(dir);
}

export function setSwarmTitle(swarmId, title) {
  const dir = swarmDirOf(swarmId);
  return withDirLock(dir, () => {
    const state = readStateUnlocked(dir);
    state.title = String(title).trim();
    if (!state.goal) state.goal = state.title;
    state.updatedAt = nowIso();
    writeJsonAtomic(path.join(dir, "state.json"), state);
    writeMirrorsUnlocked(dir, state);
    return state;
  });
}

export function setSwarmStatus(swarmId, status) {
  const dir = swarmDirOf(swarmId);
  const result = withDirLock(dir, () => {
    const state = readStateUnlocked(dir);
    if (status === "completed" && Object.values(state.roster).some((m) => m.role !== "coordinator" && m.state !== "killed")) {
      throw new Error("A worker joined during completion. Check swarm status and retry.");
    }
    state.status = status;
    state.updatedAt = nowIso();
    writeJsonAtomic(path.join(dir, "state.json"), state);
    writeMirrorsUnlocked(dir, state);
    return state;
  });
  if (status !== "running") removeSwarmFromIndex(swarmId);
  return result;
}

export function configureSwarm(swarmId, { panel, auto_verifier }) {
  const dir = swarmDirOf(swarmId);
  return withDirLock(dir, () => {
    const state = readStateUnlocked(dir);
    if (typeof auto_verifier === "boolean") state.autoVerifier = auto_verifier;
    if (typeof panel === "boolean") state.panel = panel;
    writeJsonAtomic(path.join(dir, "state.json"), state);
    return state;
  });
}

export function createPlan(swarmId, units, { goal } = {}) {
  const dir = swarmDirOf(swarmId);
  return withDirLock(dir, () => {
    const state = readStateUnlocked(dir);
    const list = units.map((label, idx) => ({
      id: idx + 1,
      seq: idx + 1,
      label: String(label).trim(),
      owner: null,
      status: "pending",
    }));
    state.plan = { goal: goal || state.goal || state.title, units: list };
    if (goal) state.goal = goal;
    state.updatedAt = nowIso();
    writeJsonAtomic(path.join(dir, "state.json"), state);
    writeMirrorsUnlocked(dir, state);
    return state.plan;
  });
}

export function addMember(
  swarmId,
  {
    name,
    role = "worker",
    runtime = "opencode",
    owner = "coordinator",
    isolation = "shared",
    workspaceMode = "inherit",
    model = "",
    threadId = "",
    taskId = "",
    link = "",
    branch = "",
    directory = "",
    group = "",
    briefSummary = "",
    allowHelpers = false,
    channels = null,
    ownedGlobs = [],
    taskIds = [],
    autoVerifier = false,
  },
) {
  const dir = swarmDirOf(swarmId);
  const validName = validateMemberName(name, role);
  const at = nowIso();
  const member = withDirLock(dir, () => {
    const state = readStateUnlocked(dir);
    if (state.roster[validName]) {
      throw new Error(`worker "${validName}" already exists (state=${state.roster[validName].state}); pick a new name`);
    }
    // Recheck under the board lock: another location can launch while a session is being created.
    if (!autoVerifier) {
      const check = validateAddRequest({ state, caller: state.roster[owner], role, workspace: workspaceMode });
      if (!check.ok) throw new Error(check.error);
    } else if (state.status !== "running" || !state.autoVerifier) {
      throw new Error("Automatic verification is no longer active.");
    }
    if (isolation === "shared" && findGlobConflicts(state, validName, ownedGlobs).length) {
      throw new Error("Glob ownership conflict on shared checkout");
    }
    const roleDefaultChannels = role === "monitor" || role === "narrator" ? [ALL] : [];
    const chanList = Array.isArray(channels) && channels.length > 0 ? channels : roleDefaultChannels;

    const m = {
      name: validName,
      runtime,
      role,
      autoVerifier,
      owner,
      isolation,
      workspaceMode,
      model,
      threadId,
      taskId,
      link,
      state: "working",
      trackStatus: role === "worker" ? "open" : "done",
      wakeMode: role === "narrator" ? "any" : "mentions",
      waitSince: 0,
      lastReadSeq: state.nextSeq - 1,
      lastPostSeq: 0,
      lastWakeSeq: 0,
      branch,
      directory,
      group: group || validName.replace(/-\d+$/, ""),
      briefSummary: String(briefSummary || "").slice(0, 140),
      allowHelpers: Boolean(allowHelpers),
      channels: chanList,
      ownedGlobs: Array.isArray(ownedGlobs) ? ownedGlobs : [],
      steps: 0,
      activity: "",
      activityKind: "",
      lastError: "",
      pausedQuota: false,
      createdAt: at,
      updatedAt: at,
    };
    state.roster[validName] = m;

    for (const tid of taskIds) {
      const unit = state.plan?.units.find((u) => u.id === tid);
      if (!unit || unit.owner) throw new Error(`Plan unit ${tid} is unavailable.`);
      unit.owner = validName;
      unit.status = "assigned";
    }

    state.updatedAt = at;
    writeJsonAtomic(path.join(dir, "state.json"), state);
    writeMirrorsUnlocked(dir, state);
    return m;
  });

  if (threadId) indexThreadMapping(threadId, swarmId, validName);
  return member;
}

export function updateMember(swarmId, name, patch) {
  const dir = swarmDirOf(swarmId);
  const key = String(name || "").toLowerCase();
  return withDirLock(dir, () => {
    const state = readStateUnlocked(dir);
    const m = state.roster[key];
    if (!m) throw new Error(`unknown member "${key}"`);
    if (patch.state !== undefined) {
      if (!VALID_STATES.has(patch.state)) throw new Error(`invalid state "${patch.state}"`);
      if (m.state === "killed" && patch.state !== "killed") {
        throw new Error(`worker "${key}" is killed and cannot be revived`);
      }
      m.state = patch.state;
      if (m.state === "killed" && m.trackStatus === "open") {
        for (const unit of state.plan?.units || []) {
          if (unit.owner === m.name) Object.assign(unit, { owner: null, status: "pending" });
        }
      }
    }
    for (const field of [
      "taskId",
      "threadId",
      "conversationId",
      "link",
      "branch",
      "model",
      "trackStatus",
      "wakeMode",
      "waitSince",
      "lastReadSeq",
      "lastPostSeq",
      "lastWakeSeq",
      "activity",
      "activityKind",
      "pendingQuestions",
      "lastError",
      "pausedQuota",
      "ownedGlobs",
    ]) {
      if (patch[field] !== undefined) m[field] = patch[field];
    }
    if (patch.ownedGlobs && m.isolation === "shared" && findGlobConflicts(state, key, patch.ownedGlobs).length) {
      throw new Error("Glob ownership conflict on shared checkout");
    }
    if (typeof patch.stepsDelta === "number") m.steps = (m.steps || 0) + patch.stepsDelta;
    if (typeof patch.steps === "number") m.steps = patch.steps;
    const at = nowIso();
    m.updatedAt = at;
    state.updatedAt = at;
    writeJsonAtomic(path.join(dir, "state.json"), state);
    writeMirrorsUnlocked(dir, state);
    return m;
  });
}

export function recordActivity(swarmId, name, { activity, activityKind = "tool", stepsDelta = 1 }) {
  try {
    return updateMember(swarmId, name, { activity, activityKind, stepsDelta });
  } catch {
    return null;
  }
}

export function advanceReadCursor(swarmId, name, seq) {
  const dir = swarmDirOf(swarmId);
  const key = String(name || "").toLowerCase();
  return withDirLock(dir, () => {
    const state = readStateUnlocked(dir);
    const m = state.roster[key];
    if (!m) return null;
    const next = Math.max(Number(m.lastReadSeq) || 0, Number(seq) || 0);
    if (next === m.lastReadSeq) return m;
    m.lastReadSeq = next;
    m.updatedAt = nowIso();
    writeJsonAtomic(path.join(dir, "state.json"), state);
    writeMirrorsUnlocked(dir, state);
    return m;
  });
}

export function trackMarker(text) {
  return /^\s*(?:@#?[a-z0-9][a-z0-9_-]*[\s,:]*)*\[(done|blocked|reopen(?:ed)?)\]/i.exec(text)?.[1].toLowerCase();
}

function appendPostLocked(dir, state, { from, text, channel = MAIN, kind = "message", control = null, reviewHead, workerPost = false }) {
  const author = String(from || "").toLowerCase();
  const chan = String(channel || MAIN).toLowerCase().replace(/^#/, "") || MAIN;
  if (!author) throw new Error("author is required");
  if (!control && (!text || !String(text).trim())) throw new Error("message body is required");

  const names = Object.keys(state.roster);
  const body = String(text ?? "");
  const seq = state.nextSeq;
  if (workerPost) {
    const member = state.roster[author];
    if (state.status !== "running" || member?.state !== "working") throw new Error("Worker is not active.");
    if (trackMarker(body) || (member.role === "verifier" && verifierVerdict(body))) {
      throw new Error("Use post_message for progress and handoffs. Return final reports and verdicts as your final reply.");
    }
  }
  if (reviewHead !== undefined && state.roster[author]?.role === "verifier" && verifierVerdict(body) === "PASS") {
    const workers = Object.values(state.roster).filter(m => m.role === "worker" && m.state !== "killed");
    if (!workers.length || workers.some(m => m.trackStatus !== "done" || m.lastPostSeq >= reviewHead)) {
      throw new Error("Review incomplete or superseded by a worker update.");
    }
  }
  const at = nowIso();

  if (chan !== MAIN && !Object.hasOwn(state.channels, chan)) {
    throw new Error(`unknown channel "#${chan}" (create it first with swarm{action:"channel", op:"create"})`);
  }
  if (chan !== MAIN && state.channels[chan]?.archived && !control) {
    throw new Error(`channel "#${chan}" is archived`);
  }

  const { mentions, all } = control ? { mentions: [], all: false } : mentionsOf(body, names);
  const chanMentions = control
    ? []
    : channelMentions(body).filter((c) => c !== MAIN && state.channels[c] && !state.channels[c].archived);

  const entry = {
    seq,
    agent: author,
    channel: chan,
    text: body,
    time: at,
    kind,
    mentions,
    channel_mentions: chanMentions,
    all,
    ...(control ? { control } : {}),
    ...(workerPost && { workerPost: true }),
  };
  fs.appendFileSync(path.join(dir, "board.jsonl"), `${JSON.stringify(entry)}\n`, "utf8");
  state.nextSeq = seq + 1;
  state.updatedAt = at;
  const authorMember = state.roster[author];
  if (authorMember) {
    authorMember.updatedAt = at;
    // Posting cannot acknowledge intervening messages the author hasn't read.
    if (authorMember.lastReadSeq === seq - 1) authorMember.lastReadSeq = seq;
    if (!control) {
      authorMember.lastPostSeq = Math.max(authorMember.lastPostSeq || 0, seq);
      const marker = kind === "brief" ? undefined : trackMarker(body);
      if (authorMember.role === "worker" && marker) {
        authorMember.trackStatus = marker === "done" ? "done" : "open";
      }
      if (
        kind !== "brief" &&
        ((authorMember.role === "verifier" && verifierVerdict(body) === "FAIL") ||
          (authorMember.role === "coordinator" && (marker === "reopen" || marker === "reopened")))
      ) {
        for (const targetName of mentions) {
          const target = state.roster[targetName];
          if (target && target.role === "worker" && target.state !== "killed") {
            target.trackStatus = "open";
          }
        }
      }
    }
  }
  writeJsonAtomic(path.join(dir, "state.json"), state);
  writeMirrorsUnlocked(dir, state);
  return { entry, state };
}

export function readBoardEntries(swarmId) {
  const dir = swarmDirOf(swarmId);
  return readBoardEntriesUnlocked(dir);
}

export function updateMonitorNudge(swarmId, seq, count, progressKey) {
  const dir = swarmDirOf(swarmId);
  return withDirLock(dir, () => {
    const state = readStateUnlocked(dir);
    state.lastMonitorNudgeSeq = Number(seq) || 0;
    state.monitorNudgeCount = Number(count) || 0;
    state.monitorProgressKey = progressKey;
    writeJsonAtomic(path.join(dir, "state.json"), state);
    return state;
  });
}

// Verdict = first word after any leading @mentions, uppercase only, so "0 fail" / "final PASS pending" don't count.
export function verifierVerdict(text) {
  const m = /^\s*(?:@#?[a-z0-9][a-z0-9_-]*[\s,:]*)*(PASS|FAIL)\b/.exec(String(text || ""));
  return m ? m[1] : null;
}

export function appendPost(swarmId, args) {
  const dir = swarmDirOf(swarmId);
  return withDirLock(dir, () => {
    const state = readStateUnlocked(dir);
    return appendPostLocked(dir, state, args);
  });
}

export function manageChannel(swarmId, { op, channel, topic = "", members = [], actor = "coordinator" }) {
  const dir = swarmDirOf(swarmId);
  if (op === "list") {
    const state = readStateUnlocked(dir);
    return { channels: Object.values(state.channels) };
  }
  const cname = validateChannelName(channel);
  return withDirLock(dir, () => {
    const state = readStateUnlocked(dir);
    if (op === "create") {
      if (state.channels[cname]) throw new Error(`channel "#${cname}" already exists`);
      state.channels[cname] = { name: cname, topic: String(topic || "").slice(0, 1024), createdBy: actor, archived: false };
      const subs = members.map((x) => String(x).toLowerCase()).filter((x) => Object.hasOwn(state.roster, x));
      const prev = {};
      const next = {};
      for (const n of subs) {
        const cur = Array.isArray(state.roster[n].channels) ? [...state.roster[n].channels] : [];
        prev[n] = [...cur];
        if (!cur.includes(ALL) && !cur.includes(cname)) cur.push(cname);
        state.roster[n].channels = cur;
        next[n] = [...cur];
      }
      const { entry } = appendPostLocked(dir, state, {
        from: actor,
        channel: cname,
        text: `Created #${cname}${topic ? `: ${topic}` : ""}`,
        kind: "control",
        control: { op: "create", channel: cname, topic, members: subs, prev, next },
      });
      return { channel: state.channels[cname], post: entry };
    }
    if (!Object.hasOwn(state.channels, cname)) throw new Error(`unknown channel "#${cname}"`);
    if (op === "archive") {
      state.channels[cname].archived = true;
      const { entry } = appendPostLocked(dir, state, {
        from: actor,
        channel: cname,
        text: `Archived #${cname}`,
        kind: "control",
        control: { op: "archive", channel: cname },
      });
      return { channel: state.channels[cname], post: entry };
    }
    if (op === "subscribe" || op === "unsubscribe") {
      const targets = members.length ? members.map((x) => String(x).toLowerCase()) : [actor];
      const validTargets = targets.filter((n) => Object.hasOwn(state.roster, n));
      const prev = {};
      const next = {};
      for (const n of validTargets) {
        const cur = Array.isArray(state.roster[n].channels) ? [...state.roster[n].channels] : [];
        prev[n] = [...cur];
        if (op === "subscribe" && !cur.includes(ALL) && !cur.includes(cname)) cur.push(cname);
        if (op === "unsubscribe") {
          const idx = cur.indexOf(cname);
          if (idx >= 0) cur.splice(idx, 1);
        }
        state.roster[n].channels = cur;
        next[n] = [...cur];
      }
      const { entry } = appendPostLocked(dir, state, {
        from: actor,
        channel: cname,
        text: `${op === "subscribe" ? "Subscribed" : "Unsubscribed"} ${validTargets.map((n) => `@${n}`).join(", ")} on #${cname}`,
        kind: "control",
        control: { op, channel: cname, members: validTargets, prev, next },
      });
      return { channel: state.channels[cname], members: validTargets, post: entry };
    }
    throw new Error(`unknown channel op "${op}"`);
  });
}

export function readPosts(swarmId, { viewerName = "coordinator", since = 0, channel = "", tail = 50, mentionsOnly = false, advanceCursor = true } = {}) {
  const dir = swarmDirOf(swarmId);
  const state = readStateUnlocked(dir);
  const allEntries = readBoardEntriesUnlocked(dir);
  const head = allEntries.length ? Number(allEntries[allEntries.length - 1].seq) || allEntries.length : 0;
  const viewer = state.roster[String(viewerName).toLowerCase()];
  const chans = Object.values(state.channels || {}).filter((c) => c.name !== MAIN);

  let visible = allEntries;
  if (viewer && chans.length > 0) {
    const view = memberView(viewer.name, viewer.role, viewer.channels, allEntries, chans);
    visible = allEntries.filter((_, idx) => view.visible[idx]);
  }

  let filtered = visible.filter((e) => (Number(e.seq) || 0) > since);
  if (channel) {
    const want = channel.toLowerCase().replace(/^#/, "");
    filtered = filtered.filter((e) => channelOf(e) === want);
  }
  if (mentionsOnly && viewer) {
    filtered = filtered.filter(
      (e) =>
        e.agent !== viewer.name &&
        ((e.mentions || []).includes(viewer.name) ||
          e.all ||
          (e.channel_mentions || []).some((c) => {
            if (!state.channels?.[c] || state.channels[c].archived) return false;
            const eff = effectiveChannels(viewer.role, viewer.channels, viewer.name);
            return eff.includes(ALL) || eff.includes(c);
          })),
    );
  }
  const totalMatching = filtered.length;
  const entries = tail > 0 ? filtered.slice(-tail) : filtered;
  if (advanceCursor && viewer && entries.length > 0) {
    const maxSeq = Number(entries[entries.length - 1].seq) || 0;
    advanceReadCursor(swarmId, viewer.name, maxSeq);
  }
  return { state, entries, head, totalMatching };
}

export function computeStallReport(state, minutes = 10, nowMs = Date.now()) {
  const thresholdMs = minutes * 60_000;
  const active = Object.values(state.roster).filter((m) => m.role !== "coordinator" && m.state !== "killed");
  const working = active.filter((m) => m.state === "working");
  const waiting = active.filter((m) => m.state === "waiting" || m.state === "stopped");

  const workingStalled = working
    .filter((m) => nowMs - Date.parse(m.updatedAt) >= thresholdMs)
    .map((m) => ({
      name: m.name,
      state: m.state,
      threadId: m.threadId,
      taskId: m.taskId,
      idleMs: nowMs - Date.parse(m.updatedAt),
    }));

  const swarmIdleMs = nowMs - Date.parse(state.updatedAt);
  const allWaitingStalled = !state.roster.coordinator?.pendingQuestions?.length &&
    working.length === 0 && waiting.length > 0 && swarmIdleMs >= thresholdMs;

  return {
    swarmId: state.swarmId,
    thresholdMinutes: minutes,
    stalled: workingStalled.length > 0 || allWaitingStalled,
    workingStalled,
    allWaitingStalled,
    swarmIdleMs,
    waitingMembers: waiting.map((m) => ({ name: m.name, state: m.state, threadId: m.threadId })),
  };
}

export function readSwarmSnapshot(swarmId, { stallMinutes = 10 } = {}) {
  const dir = swarmDirOf(swarmId);
  const state = readStateUnlocked(dir);
  const entries = readBoardEntriesUnlocked(dir);
  const stalled = computeStallReport(state, stallMinutes);
  const channels = Object.values(state.channels || {}).filter((c) => c.name !== MAIN);
  const unreadByMember = {};
  for (const m of Object.values(state.roster)) {
    if (channels.length > 0) {
      unreadByMember[m.name] = visibleUnread(m.name, m.role, m.channels, entries, m.lastReadSeq || 0, channels);
    } else {
      unreadByMember[m.name] = entries.filter((e) => e.seq > m.lastReadSeq && e.agent !== m.name).length;
    }
  }
  return { dir, state, entries, stalled, channels, unreadByMember };
}

export function stopPanelProcess(dir) {
  const pidPath = path.join(dir, "panel.pid");
  const portPath = path.join(dir, "panel.port");
  let stopped = false;
  if (fs.existsSync(pidPath)) {
    const pid = Number(fs.readFileSync(pidPath, "utf8").trim());
    if (Number.isInteger(pid) && pid > 1 && pid !== process.pid) {
      try {
        process.kill(pid, "SIGTERM");
        stopped = true;
      } catch (err) {
        if (!err || err.code !== "ESRCH") throw err;
      }
    }
    fs.rmSync(pidPath, { force: true });
  }
  fs.rmSync(portPath, { force: true });
  return stopped;
}

export function cleanupSwarm(swarmId) {
  const dir = swarmDirOf(swarmId);
  removeSwarmFromIndex(swarmId);
  if (!fs.existsSync(dir)) return { removed: false, panelStopped: false, swarmId, dir };
  const panelStopped = stopPanelProcess(dir);
  fs.rmSync(dir, { recursive: true, force: true });
  return { removed: true, panelStopped, swarmId, dir };
}

export function computeUnassignedUnits(state) {
  if (!state.plan || !Array.isArray(state.plan.units)) return [];
  return state.plan.units.filter((u) => !u.owner).map((u) => ({ id: u.id, label: u.label }));
}

export { channelRegistry };
