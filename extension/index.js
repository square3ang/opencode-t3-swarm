// Swarm board tools and lifecycle handlers shared by all sessions at an OpenCode location.

import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_MAX_SHARDS_PER_ADD,
  DEFAULT_MAX_WORKERS,
  MAX_AUTO_VERIFIER_SPAWNS,
  POST_RATE_LIMIT_PER_MINUTE,
  countWorkerSlots,
  evaluateToolCallPolicy,
  findGlobConflicts,
  resolveIsolation,
  validateAddRequest,
  validateKillRequest,
  validatePostPermission,
} from "./policy.js";
import {
  DEFAULT_MONITOR_INTERVAL_MS,
  DEFAULT_STALL_TIMEOUT_MS,
  evaluateSwarmProgress,
  startStallMonitor,
} from "./monitor.js";
import { COORDINATOR_PROTOCOL, buildMemberOpeningPrompt } from "./prompts.js";
import { MAIN, channelMentions } from "../scripts/channels.mjs";
import {
  addMember,
  advanceReadCursor,
  appendPost,
  cleanupSwarm,
  computeStallReport,
  computeUnassignedUnits,
  createPlan,
  createSwarm,
  findMemberByThreadId,
  getSwarm,
  manageChannel,
  readBoardEntries,
  readPosts,
  recordActivity,
  configureSwarm,
  setSwarmStatus,
  setSwarmTitle,
  stopPanelProcess,
  swarmDirOf,
  trackMarker,
  updateMember,
  validateMemberName,
} from "./store.js";
import { checkPendingWakePosts, createWakeController } from "./wake.js";
import { crossSessions } from "./cross.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PANEL_SCRIPT = path.resolve(__dirname, "..", "scripts", "panel.mjs");
const QUOTA_RE = /RESOURCE_EXHAUSTED|quota|\b429\b|exhausted your capacity|rate.?limit/i;

function toolJson(payload, { isError = false } = {}) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    details: payload,
    ...(isError ? { isError: true } : {}),
  };
}

function summarizeToolActivity(toolName, input) {
  const name = String(toolName || "");
  if (!name) return "";
  if (name === "swarm_wait") return "Waiting for posts";
  if (name === "read_board") return "Reading the board";
  if (name === "post_message") return "Posting to the board";
  const args = input && typeof input === "object" ? input : {};
  if (typeof args.toolSummary === "string" && args.toolSummary.trim()) return args.toolSummary.trim().slice(0, 80);
  const p = args.path || args.Path || args.file || args.file_path;
  if (typeof p === "string" && p.trim()) {
    return `${name} ${path.basename(p.trim())}`.slice(0, 80);
  }
  if (name === "swarm" && args.action) {
    return `swarm ${args.action}${args.name ? ` ${args.name}` : ""}`.slice(0, 80);
  }
  return name.slice(0, 80);
}

async function ensureLivePanel(swarmId, bridge, { forcePreview = false } = {}) {
  const dir = swarmDirOf(swarmId);
  const portPath = path.join(dir, "panel.port");
  const lastPortPath = path.join(dir, "panel.last-port");
  const previousPort = fs.existsSync(lastPortPath) ? Number(fs.readFileSync(lastPortPath, "utf8")) : 0;
  let port = 0;
  let reused = false;

  // Reuse already-running panel if healthy and owned by this swarm.
  if (fs.existsSync(portPath)) {
    const existing = Number(fs.readFileSync(portPath, "utf8").trim());
    if (Number.isInteger(existing) && existing > 0) {
      try {
        const res = await fetch(`http://127.0.0.1:${existing}/health`, { signal: AbortSignal.timeout(800), redirect: "error" });
        await res.body?.cancel();
        if (res.ok && res.headers.get("x-swarm-id") === swarmId) {
          port = existing;
          reused = true;
        }
      } catch {
        // Stale port file; spawn fresh panel below.
      }
    }
  }

  if (!port) {
    const started = await new Promise((resolve, reject) => {
      // OpenCode ships as a standalone executable, not a Node interpreter.
      const child = spawn("node", [PANEL_SCRIPT, "serve", swarmId, "--port", "0", "--reuse", "--json"], {
        env: process.env,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          child.kill("SIGTERM");
        } catch {}
        reject(new Error(`panel startup timed out: ${err}`));
      }, 6000);
      child.stdout.on("data", (chunk) => {
        if (settled) return;
        out += chunk.toString("utf8");
        const nl = out.indexOf("\n");
        if (nl !== -1) {
          settled = true;
          clearTimeout(timer);
          child.stdout.destroy();
          child.stderr.destroy();
          child.unref();
          try {
            resolve(JSON.parse(out.slice(0, nl)));
          } catch (e) {
            reject(e);
          }
        }
      });
      child.stderr.on("data", (chunk) => {
        err += chunk.toString("utf8");
      });
      child.on("error", (e) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(e);
      });
      child.on("exit", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!out.includes("\n")) reject(new Error(`panel exited (${code}): ${err}`));
      });
    });
    port = Number(started.port) || 0;
    reused = Boolean(started.reused);
  }

  const url = port ? `http://127.0.0.1:${port}/` : "";
  let previewOpened = false;
  let previewError = "";
  if (port && bridge.openPreviewPort && (forcePreview || (!reused && port !== previousPort))) {
    try {
      await bridge.openPreviewPort(port, getSwarm(swarmId).coordinatorThreadId);
      previewOpened = true;
    } catch (err) {
      previewError = err instanceof Error ? err.message : String(err);
    }
  }
  return { port, url, reused, previewOpened, ...(previewError ? { previewError } : {}) };
}

export function createT3SwarmExtension({
  t3Bridge,
  bridge: native = t3Bridge,
  autoPanel = true,
  autoSpawnVerifier = true,
  monitorIntervalMs = Number(process.env.T3_SWARM_MONITOR_INTERVAL_MS) || DEFAULT_MONITOR_INTERVAL_MS,
  stallTimeoutMs = Number(process.env.T3_SWARM_STALL_TIMEOUT_MS) || DEFAULT_STALL_TIMEOUT_MS,
} = {}) {
  return function registerSwarm(host) {
    const bridge = crossSessions(native, {
      post: (sessionID, body, signal, reviewHead) => postTool.execute("cli", { body }, signal, undefined, { sessionID, reviewHead }),
      idle: (sessionID) => markIdleIfMember({ resume: true }, { sessionID }),
    });
    const panelOpeningBySwarm = new Map();
    const postTimestamps = new Map();
    const monitors = new Map();
    const boardWatchers = new Map();
    const spawning = new Set();
    const coordinatorWaits = new Map();
    const lastIdleReminder = new Map();
    const completing = new Set();

    function buildCoverageNudge(state) {
      const unassigned = computeUnassignedUnits(state);
      if (unassigned.length === 0) return null;
      const liveWorkers = countWorkerSlots(state);
      if (liveWorkers >= DEFAULT_MAX_WORKERS) {
        return `@coordinator [coverage] ${unassigned.length} unit(s) unassigned and worker cap ${DEFAULT_MAX_WORKERS} is reached. Finish current tracks so units free, or group remaining units.`;
      }
      return `@coordinator [coverage] ${unassigned.length} unit(s) unassigned, ${liveWorkers} worker(s) live (cap ${DEFAULT_MAX_WORKERS}). Spawn one worker per unit, group units via add{task_ids:[...]}, or shard with add{tasks}.`;
    }

    async function maybeAutoSpawnVerifier(swarmId, state, triggerPost, author, signal) {
      if (!state.autoVerifier || state.status !== "running") return null;
      if (author.role !== "worker") return null;
      const worker = state.roster[author.name];
      if (worker?.state === "killed" || worker?.trackStatus !== "done" || trackMarker(triggerPost.text) !== "done") return null;

      const verifiers = Object.values(state.roster).filter((m) => m.role === "verifier");
      const liveVerifier = verifiers.find((v) => v.state !== "killed");
      if (triggerPost.channel !== MAIN && (!liveVerifier || !readPosts(swarmId, {
        viewerName: liveVerifier.name, since: triggerPost.seq - 1, tail: 0, advanceCursor: false,
      }).entries.some((p) => p.seq === triggerPost.seq))) {
        return { status: "deferred", reason: "Verifier cannot see this topic. Post a shareable [done] summary on main." };
      }
      if (liveVerifier?.lastReadSeq >= triggerPost.seq) {
        return { status: "in_progress", verifier: liveVerifier.name };
      }

      const tracks = Object.values(state.roster)
        .filter((m) => m.role === "worker" && m.state !== "killed")
        .map((m) => m.directory ? `${m.name} (${m.directory})` : m.name);
      const brief = [
        `[verify] Verify completed work reported by ${author.name} in #${triggerPost.seq}.`,
        `Active/completed worker tracks: ${tracks.join(", ") || author.name}.`,
        // No @handles below: every @name in a brief wakes that member.
        `Read the board, inspect diffs/branches and run concrete checks. Start each report with the verdict word: FAIL (with file:line, mentioning the owning worker) or PASS (mentioning the coordinator) once all ready tracks pass; incremental notes must not start with PASS/FAIL.`,
      ].join("\n");

      // Keep the verifier's conversation when another track becomes ready.
      if (liveVerifier) {
        const { entry: briefPost, state: freshState } = appendPost(swarmId, {
          from: "coordinator",
          channel: "main",
          text: `@${liveVerifier.name} ${brief}`,
          kind: "handoff",
        });
        const freshVerifier = freshState.roster[liveVerifier.name];
        // Keep a visible request for swarm_wait or the next idle hook if review is busy.
        if (freshVerifier.state === "working") return { status: "in_progress", verifier: liveVerifier.name };
        const wake = await wakeController.wakeMember(swarmId, freshVerifier, briefPost);
        return {
          status: wake.status === "woken" ? "woken" : wake.status,
          name: liveVerifier.name,
          sessionID: liveVerifier.threadId,
          threadId: liveVerifier.threadId,
          brief_seq: briefPost.seq,
          wake,
        };
      }

      if (verifiers.filter((v) => v.autoVerifier).length >= MAX_AUTO_VERIFIER_SPAWNS) {
        return { status: "cap_reached", max: MAX_AUTO_VERIFIER_SPAWNS };
      }

      let idx = verifiers.length + 1;
      let verifierName = idx === 1 ? "verifier" : `verifier-${idx}`;
      while (state.roster[verifierName]) {
        idx += 1;
        verifierName = `verifier-${idx}`;
      }

      const key = `${swarmId}/${verifierName}`;
      if (spawning.has(key)) return { status: "in_progress", verifier: verifierName };
      spawning.add(key);
      try {
        const openingPrompt = buildMemberOpeningPrompt({
          swarmId,
          name: verifierName,
          role: "verifier",
          owner: "coordinator",
          brief,
          workspaceMode: "inherit",
          ownedGlobs: [],
          channels: ["main"],
          allowHelpers: false,
        });
        const delegated = await bridge.delegateTask({
          parentID: state.coordinatorThreadId,
          name: verifierName,
          signal,
          task: openingPrompt,
          brief,
          title: `[swarm:${state.title}] @${verifierName} (verifier)`,
          role: "verifier",
          isolation: "shared",
        });
        const { briefPost } = await registerMember(swarmId, delegated, {
          name: verifierName,
          role: "verifier",
          owner: "coordinator",
          isolation: "shared",
          workspaceMode: "inherit",
          model: delegated.model || "inherit",
          autoVerifier: true,
          group: "verifier",
          briefSummary: `Verify #${triggerPost.seq} (@${author.name})`,
          allowHelpers: false,
          channels: [],
        }, brief);
        return {
          status: "spawned",
          name: verifierName,
          sessionID: delegated.childThreadId,
          threadId: delegated.childThreadId,
          taskId: delegated.taskId,
          brief_seq: briefPost.seq,
        };
      } catch (err) {
        return {
          status: "deferred",
          reason: err instanceof Error ? err.message : String(err),
        };
      } finally {
        spawning.delete(key);
      }
    }

    async function registerMember(swarmId, delegated, record, brief) {
      let member;
      try {
        member = addMember(swarmId, {
          ...record,
          threadId: delegated.childThreadId,
          taskId: delegated.taskId,
          link: delegated.link,
          directory: delegated.directory,
        });
        const { entry: briefPost } = appendPost(swarmId, {
          from: record.owner,
          channel: record.channels[0] || "main",
          text: `@${record.name} ${brief}`,
          kind: "brief",
        });
        // Child hooks and tools can fire as soon as OpenCode admits the prompt.
        await delegated.start?.();
        return { member, briefPost };
      } catch (error) {
        if (member) updateMember(swarmId, member.name, { state: "killed", lastError: error.message });
        await delegated.discard?.();
        throw error;
      }
    }

    function resolveContext(ctx) {
      const threadId = ctx?.sessionID || bridge.getCurrentThreadId?.();
      if (!threadId) throw new Error("Missing OpenCode session ID.");
      return { threadId, ...findMemberByThreadId(threadId) };
    }

    function ensureMonitorRunning(swarmId) {
      if (monitors.has(swarmId)) return;
      // Only the coordinator owns the transports for waking idle siblings across processes.
      let head = getSwarm(swarmId).nextSeq - 1;
      const watcher = fs.watch(swarmDirOf(swarmId), { persistent: false }, (_, file) => {
        if (file && file !== "state.json") return;
        try {
          const state = getSwarm(swarmId);
          if (state.status !== "running" || state.nextSeq <= head + 1) return;
          const previous = head;
          head = state.nextSeq - 1;
          for (const entry of readBoardEntries(swarmId)) {
            if (entry.seq > previous && entry.seq <= head && entry.workerPost) {
              void wakeController.notifyAfterPost(swarmId, state, entry).catch(err => console.error("Worker handoff:", err.message));
            }
          }
        } catch (error) {
          if (error.code !== "ENOENT") console.error("Worker board:", error.message);
        }
      });
      watcher.on("error", err => console.error("Worker board:", err.message));
      boardWatchers.set(swarmId, watcher);
      const checkPanel = () => {
        const dir = swarmDirOf(swarmId);
        if (!fs.existsSync(path.join(dir, "panel.last-port")) && !fs.existsSync(path.join(dir, "panel.port"))) return;
        void maybeOpenPanel(swarmId).then((res) => {
          if (res?.error) console.error("Swarm panel recovery:", res.error);
        }).catch((err) => console.error("Swarm panel recovery:", err.message));
      };
      monitors.set(swarmId, startStallMonitor({
        getSwarmId: () => swarmId,
        checkPanel,
        wakeController,
        intervalMs: monitorIntervalMs,
        stallTimeoutMs,
        maxWorkers: DEFAULT_MAX_WORKERS,
      }));
      checkPanel();
    }

    function stopMonitor(swarmId) {
      lastIdleReminder.delete(swarmId);
      boardWatchers.get(swarmId)?.close();
      boardWatchers.delete(swarmId);
      monitors.get(swarmId)?.stop();
      monitors.delete(swarmId);
      panelOpeningBySwarm.delete(swarmId);
      for (const key of postTimestamps.keys()) if (key.startsWith(`${swarmId}/`)) postTimestamps.delete(key);
    }

    function ensureCoordinatorSwarm(ctx, { title, goal } = {}) {
      const resolved = resolveContext(ctx);
      if (resolved.state && resolved.member) {
        if (resolved.member.role === "coordinator") ensureMonitorRunning(resolved.swarmId);
        return resolved;
      }
      const tid = resolved.threadId;
      const state = createSwarm({
        title: title || "Swarm",
        goal: goal || title || "",
        coordinatorThreadId: tid,
        coordinatorRuntime: bridge.coordinatorRuntime,
        autoVerifier: autoSpawnVerifier,
      });
      ensureMonitorRunning(state.swarmId);
      return { threadId: tid, swarmId: state.swarmId, state, member: state.roster.coordinator, created: true };
    }

    async function maybeOpenPanel(swarmId, { forcePreview = false, panel, auto_verifier } = {}) {
      const state = panel !== undefined || auto_verifier !== undefined
        ? configureSwarm(swarmId, { panel, auto_verifier })
        : getSwarm(swarmId);
      if (!forcePreview && !(state.panel ?? autoPanel)) return null;
      if (state.status !== "running") return null;

      // Deduplicate concurrent tool calls in the same turn so only one panel server starts.
      const inflight = panelOpeningBySwarm.get(swarmId);
      if (inflight) {
        const res = await inflight;
        if (!forcePreview || res?.previewOpened) return res;
      }

      const run = (async () => {
        try {
          const res = await ensureLivePanel(swarmId, bridge, { forcePreview });
          if (res.reused && !forcePreview) return null;
          return res;
        } catch (err) {
          return { error: err instanceof Error ? err.message : String(err) };
        } finally {
          if (panelOpeningBySwarm.get(swarmId) === run) {
            panelOpeningBySwarm.delete(swarmId);
          }
        }
      })();
      panelOpeningBySwarm.set(swarmId, run);
      return run;
    }

    const wakeController = createWakeController({ bridge });

    // --- Tool 1: swarm ---
    host.registerTool({
      name: "swarm",
      label: "Swarm",
      description:
        "Manage OpenCode and AGY swarm members: status, models, title, plan, add, model, kill, channel, claim, panel, complete.",
      parameters: {
        type: "object",
        required: ["action"],
        properties: {
          action: {
            type: "string",
            enum: ["status", "models", "title", "plan", "add", "model", "kill", "channel", "claim", "panel", "complete"],
          },
          title: { type: "string", description: "Swarm title for action:'title'." },
          goal: { type: "string", description: "Swarm goal for action:'title' or 'plan'." },
          tasks: {
            type: "array",
            items: { type: "string" },
            description: "Unit labels for action:'plan', or per-worker slice targets for sharded action:'add'.",
          },
          task_ids: {
            type: "array",
            items: { type: "integer" },
            description: "Plan unit ids assigned to this action:'add'.",
          },
          name: { type: "string", description: "Lowercase worker name for add or kill." },
          runtime: { type: "string", enum: ["opencode", "agy"], description: "Default opencode. T3 creates child threads for shared workers and verifiers without helpers." },
          role: { type: "string", enum: ["worker", "verifier", "monitor", "narrator"] },
          brief: { type: "string", description: "Self-contained worker assignment brief for action:'add'." },
          workspace: { type: "string", enum: ["inherit", "share", "branch"], description: "'share'/'branch' = isolated OpenCode worktree; 'inherit' = shared checkout." },
          n: { type: "integer", minimum: 1, maximum: 8, description: "Spawn N homogeneous copies (<name>-1..<name>-N)." },
          provider: { type: "string", description: "Native OpenCode only. Omit for CLI members." },
          model: { type: "string", description: "OpenCode: provider/model or provider/model#variant. AGY: AGY model ID only. Omit for native inheritance or CLI defaults." },
          variant: { type: "string", description: "Native OpenCode only. Omit for CLI members." },
          allow_helpers: { type: "boolean", description: "Native OpenCode workers only. CLI members cannot spawn helpers with any model." },
          channels: { type: "array", items: { type: "string" }, description: "Initial subscribed channels." },
          owned_globs: { type: "array", items: { type: "string" }, description: "File globs owned on shared checkout." },
          globs: { type: "array", items: { type: "string" }, description: "File globs for action:'claim'." },
          op: { type: "string", enum: ["create", "subscribe", "unsubscribe", "list", "archive"], description: "Channel op for action:'channel'." },
          channel: { type: "string", description: "Channel name for action:'channel'." },
          topic: { type: "string", description: "Channel topic for create." },
          members: { type: "array", items: { type: "string" }, description: "Member names for channel subscribe/unsubscribe/create." },
          panel: { type: "boolean", description: "The local board opens automatically. Omit unless the user explicitly requests otherwise." },
          auto_verifier: { type: "boolean", description: "Set false to disable auto-spawning a fresh @verifier on worker [done]." },
          summary: { type: "string", description: "Completion summary for action:'complete'." },
          cleanup: { type: "boolean", description: "Remove temporary board dir on complete (default true)." },
        },
      },
      async execute(_callId, params, _signal, _onUpdate, ctx) {
        if (ctx?.workerPost) return toolJson({ ok: false, error: "Cross workers cannot manage a swarm." }, { isError: true });
        const input = params || {};
        const action = String(input.action || "");
        let provisional;
        let closing;
        try {
          if (action === "models") {
            const caps = await bridge.getCapabilities();
            return toolJson({ ok: true, capabilities: caps });
          }

          if (action === "model") {
            const { state, member, swarmId } = resolveContext(ctx);
            if (!state || member.role !== "coordinator") throw new Error("Only @coordinator may switch worker models.");
            const target = state.roster[input.name];
            if (!target?.threadId || target.role === "coordinator" || target.state === "killed") throw new Error("Select a live worker.");
            if (target.threadId.startsWith("cli:") || target.threadId.startsWith("thread:delegated-task:")) throw new Error("CLI and T3 models are selected at add time.");
            const model = await bridge.switchModel(target.threadId, input, _signal);
            updateMember(swarmId, target.name, { model });
            return toolJson({ ok: true, name: target.name, model });
          }

          if (action === "title") {
            const title = String(input.title || "").trim();
            if (!title) return toolJson({ ok: false, error: "title is required." }, { isError: true });
            const { swarmId, member } = ensureCoordinatorSwarm(ctx, { title, goal: input.goal });
            if (member.role !== "coordinator") {
              return toolJson({ ok: false, error: "Only @coordinator may set the swarm title." }, { isError: true });
            }
            const state = setSwarmTitle(swarmId, title);
            const panelInfo = await maybeOpenPanel(swarmId, input);
            return toolJson({ ok: true, swarm_id: swarmId, title: state.title, panel: panelInfo });
          }

          if (action === "plan") {
            const units = Array.isArray(input.tasks)
              ? input.tasks.map((t) => String(t).trim()).filter(Boolean)
              : [];
            if (units.length === 0) {
              return toolJson({ ok: false, error: "tasks must be a non-empty array of unit labels." }, { isError: true });
            }
            const { swarmId, member } = ensureCoordinatorSwarm(ctx, { goal: input.goal });
            if (member.role !== "coordinator") {
              return toolJson({ ok: false, error: "Only @coordinator may record the swarm plan." }, { isError: true });
            }
            const plan = createPlan(swarmId, units, { goal: input.goal });
            const state = getSwarm(swarmId);
            const lines = [`#plan ${state.title}`, ...plan.units.map((u) => `${u.seq}. ${u.label}`)];
            const { entry } = appendPost(swarmId, { from: "coordinator", text: lines.join("\n"), kind: "brief" });
            const panelInfo = await maybeOpenPanel(swarmId, input);
            return toolJson({
              ok: true,
              swarm_id: swarmId,
              post_seq: entry.seq,
              units: plan.units,
              panel: panelInfo,
            });
          }

          if (action === "status") {
            const { swarmId, state } = resolveContext(ctx);
            if (!state) return toolJson({ ok: true, swarm: null, message: "No active swarm in this session." });
            const stall = computeStallReport(state);
            const entries = readBoardEntries(swarmId);
            const progress = evaluateSwarmProgress(state, entries);
            const members = Object.values(state.roster).map((m) => ({
              name: m.name,
              runtime: m.runtime || "opencode",
              conversationId: m.conversationId,
              role: m.role,
              owner: m.owner,
              state: m.state,
              trackStatus: m.trackStatus || (m.role === "worker" ? "open" : "done"),
              isolation: m.isolation,
              model: m.model || "inherit",
              threadId: m.threadId,
              sessionID: m.threadId,
              taskId: m.taskId,
              link: m.link || "",
              steps: m.steps,
              activity: m.activity,
              lastReadSeq: m.lastReadSeq,
              lastError: m.lastError,
              pausedQuota: m.pausedQuota,
              branch: m.branch || "",
              directory: m.directory || "",
            }));
            return toolJson({
              ok: true,
              swarm_id: swarmId,
              title: state.title,
              goal: state.goal,
              status: state.status,
              head: state.nextSeq - 1,
              open_workers: progress.openWorkers.map((w) => w.name),
              has_fresh_verifier_pass: progress.hasPass,
              ready_to_complete: progress.allTracksDoneAndPassed,
              awaiting_user: Boolean(state.roster.coordinator?.pendingQuestions?.length),
              unassigned_units: progress.unassignedUnits,
              stalled: stall.stalled,
              members,
            });
          }

          if (action === "panel") {
            const { swarmId, state } = resolveContext(ctx);
            if (!state) return toolJson({ ok: false, error: "No active swarm to display." }, { isError: true });
            const panelInfo = await maybeOpenPanel(swarmId, { forcePreview: true, panel: true });
            return toolJson({ ok: true, swarm_id: swarmId, panel: panelInfo });
          }

          if (action === "channel") {
            const { swarmId, state, member } = resolveContext(ctx);
            if (!state || !member) return toolJson({ ok: false, error: "No active swarm." }, { isError: true });
            const op = String(input.op || "list");
            const res = manageChannel(swarmId, {
              op,
              channel: input.channel,
              topic: input.topic,
              members: Array.isArray(input.members) ? input.members : [],
              actor: member.name,
            });
            return toolJson({ ok: true, ...res });
          }

          if (action === "claim") {
            const { swarmId, state, member } = resolveContext(ctx);
            if (!state || !member) return toolJson({ ok: false, error: "No active swarm." }, { isError: true });
            const globs = Array.isArray(input.globs) ? input.globs.map((g) => String(g).trim()).filter(Boolean) : [];
            if (globs.length === 0) return toolJson({ ok: false, error: "globs is required." }, { isError: true });
            const conflicts = findGlobConflicts(state, member.name, globs);
            if (conflicts.length > 0) {
              return toolJson({ ok: false, error: "Glob ownership conflict", conflicts }, { isError: true });
            }
            const merged = [...new Set([...(member.ownedGlobs || []), ...globs])];
            updateMember(swarmId, member.name, { ownedGlobs: merged });
            return toolJson({ ok: true, member: member.name, owned_globs: merged });
          }

          if (action === "add") {
            if (input.fork) throw new Error("Swarm subagents start with fresh context. Cite board posts by #seq.");
            const baseName = String(input.name || "").trim().toLowerCase();
            const brief = String(input.brief || "").trim();
            if (!baseName) return toolJson({ ok: false, error: "name is required for add." }, { isError: true });
            if (!brief) return toolJson({ ok: false, error: "brief is required for add." }, { isError: true });

            const role = String(input.role || "worker");
            const runtime = input.runtime === undefined ? "opencode" : input.runtime;
            if (!["opencode", "agy"].includes(runtime)) throw new Error("Unknown swarm runtime.");
            const workspace = String(input.workspace || "inherit");
            if (input.n !== undefined && (!Number.isInteger(input.n) || input.n < 1)) throw new Error("n must be a positive integer.");
            const tasks = Array.isArray(input.tasks) && input.tasks.length > 0 ? input.tasks.map(String) : null;
            const count = tasks ? tasks.length : Number.isInteger(input.n) && input.n > 1 ? input.n : 1;

            const { swarmId, state, member: caller, created } = ensureCoordinatorSwarm(ctx);
            if (created) provisional = state;
            const check = validateAddRequest({
              state,
              caller,
              role,
              workspace,
              count,
              maxWorkers: DEFAULT_MAX_WORKERS,
              maxShards: DEFAULT_MAX_SHARDS_PER_ADD,
            });
            if (!check.ok) return toolJson(check, { isError: true });

            const isolation = resolveIsolation(role, workspace);
            const ownedGlobs = (input.owned_globs || []).map((g) => g.trim());
            if (ownedGlobs.includes("")) throw new Error("Owned globs must not be empty.");
            if (isolation === "shared" && ownedGlobs.length > 0) {
              if (count > 1) throw new Error("Use separate adds for disjoint owned_globs, or use isolated worktrees.");
              const conflicts = findGlobConflicts(state, baseName, ownedGlobs);
              if (conflicts.length > 0) {
                return toolJson({ ok: false, error: "Glob ownership conflict on shared checkout", conflicts }, { isError: true });
              }
            }

            const names =
              tasks || count > 1 ? Array.from({ length: count }, (_, i) => `${baseName}-${i + 1}`) : [baseName];
            for (const name of names) {
              validateMemberName(name, role);
              if (state.roster[name] || spawning.has(`${swarmId}/${name}`)) throw new Error(`Worker "${name}" already exists.`);
            }
            const channels = Array.isArray(input.channels) ? input.channels.map((c) => String(c).replace(/^#/, "").toLowerCase()) : [];
            for (const channel of channels) {
              if (!Object.hasOwn(state.channels, channel) || state.channels[channel].archived) throw new Error(`Unknown or archived channel #${channel}.`);
            }
            const taskIds = Array.isArray(input.task_ids) ? input.task_ids : [];
            if (count > 1 && taskIds.length > count) throw new Error("Use at most one task ID per shard.");
            if (new Set(taskIds).size !== taskIds.length || taskIds.some((id) => !state.plan?.units.some((u) => u.id === id && !u.owner))) {
              throw new Error("Each task ID must refer to a distinct unassigned plan unit.");
            }
            if (tasks?.some((task) => !task.trim())) throw new Error("Task slices must not be empty.");
            const panelInfo = caller.role === "coordinator" ? await maybeOpenPanel(swarmId, input) : null;

            const spawned = [];
            for (let i = 0; i < names.length; i++) {
              _signal?.throwIfAborted();
              const workerName = names[i];
              const key = `${swarmId}/${workerName}`;
              if (spawning.has(key) || getSwarm(swarmId).roster[workerName]) throw new Error(`Worker "${workerName}" already exists.`);
              const sliceText = tasks ? `${brief}\n\nAssigned slice: ${tasks[i]}` : brief;
              const allowHelpers = Boolean(input.allow_helpers) && caller.role === "coordinator" && role === "worker";
              const openingPrompt = buildMemberOpeningPrompt({
                swarmId,
                name: workerName,
                role,
                owner: caller.name,
                brief: sliceText,
                workspaceMode: isolation === "worktree" ? workspace : "inherit",
                ownedGlobs,
                channels: channels.length > 0 ? channels : ["main"],
                allowHelpers,
                directory: role === "narrator" ? swarmDirOf(swarmId) : undefined,
              });

              spawning.add(key);
              try {
                const delegated = await bridge.delegateTask({
                  parentID: caller.threadId,
                  name: workerName,
                  signal: _signal,
                  task: openingPrompt,
                  brief: sliceText,
                  title: `[swarm:${state.title}] @${workerName} (${role})`,
                  role, runtime, isolation, allowHelpers, target: input,
                });
                const { member, briefPost } = await registerMember(swarmId, delegated, {
                  name: workerName,
                  runtime,
                  role,
                  owner: caller.name,
                  isolation,
                  workspaceMode: isolation === "worktree" ? workspace : "inherit",
                  model: delegated.model || "inherit",
                  group: baseName,
                  briefSummary: sliceText.split("\n")[0],
                  allowHelpers, channels, ownedGlobs,
                  taskIds: count === 1 ? taskIds : taskIds.slice(i, i + 1),
                }, sliceText);
                provisional = undefined;
                spawned.push({
                  name: member.name,
                  runtime,
                  role: member.role,
                  isolation: member.isolation,
                  sessionID: member.threadId,
                  threadId: member.threadId,
                  taskId: member.taskId,
                  ...(member.link && { link: member.link }),
                  directory: delegated.directory,
                  brief_seq: briefPost.seq,
                });
              } catch (error) {
                if (error?._tag === "Tool.Error" || _signal?.aborted) throw error;
                return toolJson({ ok: false, error: error.message, spawned }, { isError: true });
              } finally {
                spawning.delete(key);
              }
            }

            const updatedState = getSwarm(swarmId);
            const coverageNudge = buildCoverageNudge(updatedState);
            return toolJson({
              ok: true,
              swarm_id: swarmId,
              spawned,
              unassigned_units: computeUnassignedUnits(updatedState),
              ...(coverageNudge ? { coverage_nudge: coverageNudge } : {}),
              ...(panelInfo ? { panel: panelInfo } : {}),
            });
          }

          if (action === "kill") {
            const { swarmId, state, member: caller } = resolveContext(ctx);
            if (!state || !caller) return toolJson({ ok: false, error: "No active swarm." }, { isError: true });
            const check = validateKillRequest({ state, caller, targetName: input.name });
            if (!check.ok) return toolJson(check, { isError: true });
            const target = check.target;

            if (target.taskId) await bridge.cancelTask(target.taskId, target.threadId);
            updateMember(swarmId, target.name, { state: "killed", activity: "" });
            appendPost(swarmId, { from: caller.name, text: `Killed @${target.name}.`, kind: "status" });
            return toolJson({ ok: true, killed: target.name });
          }

          if (action === "complete") {
            const { swarmId, state, member: caller } = resolveContext(ctx);
            if (!state || !caller) return toolJson({ ok: false, error: "No active swarm." }, { isError: true });
            if (caller.role !== "coordinator") {
              return toolJson({ ok: false, error: "Only @coordinator may complete the swarm." }, { isError: true });
            }
            if ([...spawning].some((key) => key.startsWith(`${swarmId}/`))) throw new Error("Wait for pending worker launches before completing.");
            if (completing.has(swarmId)) throw new Error("Completion already in progress.");
            closing = swarmId;
            completing.add(swarmId);
            updateMember(swarmId, caller.name, { state: "working" });
            // Cancel any remaining live worker tasks cleanly.
            const cancelled = [];
            for (const m of Object.values(state.roster)) {
              if (m.role === "coordinator" || m.state === "killed") continue;
              if (m.taskId) {
                await bridge.cancelTask(m.taskId, m.threadId);
                cancelled.push(m.name);
              }
              updateMember(swarmId, m.name, { state: "killed" });
            }
            const summary = input.summary?.trim();
            if (summary) {
              const text = `[done] ${summary}`;
              const last = readBoardEntries(swarmId).at(-1);
              if (last?.agent !== "coordinator" || last.channel !== MAIN || last.text !== text) {
                appendPost(swarmId, { from: "coordinator", text, kind: "status" });
              }
            }
            setSwarmStatus(swarmId, "completed");
            const shouldCleanup = input.cleanup !== false;
            const cleaned = shouldCleanup
              ? cleanupSwarm(swarmId)
              : { removed: false, panelStopped: stopPanelProcess(swarmDirOf(swarmId)) };
            stopMonitor(swarmId);
            return toolJson({
              ok: true, swarm_id: swarmId, status: "completed", cancelled, cleanup: cleaned,
              ...(summary ? { summary } : {}),
              next: "Give the user one final answer in chat now, including results, checks and remaining limits. Do not repeat a report already sent.",
            });
          }

          return toolJson({ ok: false, error: `Unknown swarm action "${action}".` }, { isError: true });
        } catch (err) {
          if (err?._tag === "Tool.Error" || _signal?.aborted) throw err;
          return toolJson({ ok: false, error: err instanceof Error ? err.message : String(err) }, { isError: true });
        } finally {
          if (closing) completing.delete(closing);
          // A rejected first add must not disable native subagents for the whole session.
          if (provisional) {
            const { swarmId, coordinatorThreadId, createdAt } = provisional;
            const current = findMemberByThreadId(coordinatorThreadId)?.state;
            if (current?.swarmId === swarmId && current.updatedAt === createdAt && current.nextSeq === 1 &&
                !current.plan && Object.keys(current.roster).length === 1 &&
                ![...spawning].some((key) => key.startsWith(`${swarmId}/`))) {
              stopMonitor(swarmId);
              cleanupSwarm(swarmId);
            }
          }
        }
      },
    });

    // --- Tool 2: post_message ---
    const postTool = {
      name: "post_message",
      label: "Post Board Message",
      description:
        "Post a message to the shared swarm board and wake waiting @mentioned, @all, or @#channel members.",
      promptSnippet:
        "Post to the shared swarm board; automatically wakes waiting @mentioned/@all/@#channel members.",
      parameters: {
        type: "object",
        required: ["body"],
        properties: {
          body: { type: "string", description: "Message text (use @name, @all, @#channel, and #seq citations)." },
          channel: { type: "string", description: "Target channel name (default: 'main')." },
          kind: { type: "string", enum: ["message", "handoff", "blocker", "decision", "status"] },
        },
      },
      async execute(_callId, params, _signal, _onUpdate, ctx) {
        const { swarmId, state, member: caller } = resolveContext(ctx);
        if (!state || !caller) {
          return toolJson({ ok: false, error: "No active swarm in this session." }, { isError: true });
        }
        const perm = validatePostPermission({ caller });
        if (!perm.ok) return toolJson(perm, { isError: true });

        // Simple 60/min rate guard matching opencode-swarm.
        const now = Date.now();
        const key = `${swarmId}/${caller.name}`;
        const recent = (postTimestamps.get(key) || []).filter((ts) => now - ts < 60_000);
        if (recent.length >= POST_RATE_LIMIT_PER_MINUTE) {
          return toolJson({ ok: false, error: "Post rate limit exceeded (60/min)." }, { isError: true });
        }
        recent.push(now);
        postTimestamps.set(key, recent);

        let entry, freshState;
        try {
          ({ entry, state: freshState } = appendPost(swarmId, {
            from: caller.name,
            channel: params?.channel || "main",
            text: params?.body,
            kind: params?.kind || "message",
            reviewHead: ctx?.reviewHead,
            workerPost: ctx?.workerPost,
          }));
        } catch (err) {
          // Failed post must not consume rate-limit budget.
          if (recent[recent.length - 1] === now) recent.pop();
          return toolJson({ ok: false, error: err instanceof Error ? err.message : String(err) }, { isError: true });
        }

        if (ctx?.workerPost) return toolJson({ ok: true, seq: entry.seq, channel: entry.channel, mentions: entry.mentions });

        // Post is committed: later failures become warnings, never ok:false (would invite duplicate retries).
        const warnings = [];
        const errMsg = (err) => (err instanceof Error ? err.message : String(err));
        let wakeResults = [];
        try {
          wakeResults = await wakeController.notifyAfterPost(swarmId, freshState, entry);
        } catch (err) {
          warnings.push(`wake failed: ${errMsg(err)}`);
        }
        for (const w of wakeResults) {
          if (w.status === "wake_failed") warnings.push(`wake @${w.name} failed: ${w.error}`);
        }
        let autoVerifier = null;
        try {
          autoVerifier = await maybeAutoSpawnVerifier(swarmId, getSwarm(swarmId), entry, caller, _signal);
        } catch (err) {
          warnings.push(`auto-verifier spawn failed: ${errMsg(err)}`);
        }

        // If all worker tracks are done and verified PASS, wake a waiting @coordinator immediately.
        let progress = { hasPass: false, allTracksDoneAndPassed: false };
        try {
          const latestState = getSwarm(swarmId);
          progress = evaluateSwarmProgress(latestState, readBoardEntries(swarmId));
          const coordAlreadyWoken = wakeResults.some((w) => w.name === "coordinator" && w.status === "woken");
          if (
            progress.allTracksDoneAndPassed &&
            !coordAlreadyWoken &&
            latestState.roster.coordinator?.state === "waiting"
          ) {
            const coordWake = await wakeController.wakeMember(swarmId, latestState.roster.coordinator, entry, {
              extraNote: `All worker tracks are done and verified PASS. Call swarm{action:"complete"} when ready.`,
            });
            wakeResults.push(coordWake);
            if (coordWake.status === "wake_failed") warnings.push(`wake @coordinator failed: ${coordWake.error}`);
          }
        } catch (err) {
          warnings.push(`coordinator completion wake failed: ${errMsg(err)}`);
        }

        const channels = freshState?.channels || {};
        for (const ch of new Set(channelMentions(String(entry.text ?? params?.body ?? "")))) {
          if (ch === MAIN) continue;
          if (!channels[ch]) warnings.push(`@#${ch} addressed nobody (unknown channel)`);
          else if (channels[ch].archived) warnings.push(`@#${ch} addressed nobody (archived channel)`);
        }

        return toolJson({
          ok: true,
          seq: entry.seq,
          channel: entry.channel,
          mentions: entry.mentions,
          channel_mentions: entry.channel_mentions,
          all: entry.all,
          wakes: wakeResults,
          has_fresh_verifier_pass: progress.hasPass,
          ...(progress.allTracksDoneAndPassed ? { ready_to_complete: true } : {}),
          ...(autoVerifier ? { auto_verifier: autoVerifier } : {}),
          ...(warnings.length > 0 ? { warnings } : {}),
        });
      },
    };
    host.registerTool(postTool);

    // --- Tool 3: read_board ---
    host.registerTool({
      name: "read_board",
      label: "Read Swarm Board",
      description:
        "Read posts from the shared swarm board (channel-scoped) and advance your read cursor so unread counts stay accurate.",
      promptSnippet: "Read recent or unread posts from the shared swarm board and advance your read cursor.",
      parameters: {
        type: "object",
        properties: {
          since: { type: "integer", minimum: 0, description: "Return posts with seq > since (default: 0)." },
          channel: { type: "string", description: "Filter to one channel." },
          tail: { type: "integer", minimum: 1, maximum: 200, description: "Max newest posts to return (default 50)." },
          mentions_only: { type: "boolean", description: "Only posts mentioning you, @all, or your subscribed channels." },
        },
      },
      async execute(_callId, params, _signal, _onUpdate, ctx) {
        const { swarmId, state, member } = resolveContext(ctx);
        if (!state || !member) {
          return toolJson({ ok: false, error: "No active swarm in this session." }, { isError: true });
        }
        if (params?.tail !== undefined && params?.tail !== null && !(Number.isInteger(params.tail) && params.tail >= 1)) {
          return toolJson({ ok: false, error: "tail must be a positive integer" }, { isError: true });
        }
        const since = typeof params?.since === "number" ? params.since : 0;
        const { entries, head, totalMatching } = readPosts(swarmId, {
          viewerName: member.name,
          since,
          channel: params?.channel || "",
          tail: Math.min(params?.tail ?? 50, 200),
          mentionsOnly: Boolean(params?.mentions_only),
          advanceCursor: true,
        });
        return toolJson({
          ok: true,
          swarm_id: swarmId,
          viewer: member.name,
          head,
          total_matching: totalMatching,
          posts: entries.map((e) => ({
            seq: e.seq,
            channel: e.channel,
            agent: e.agent,
            time: e.time,
            mentions: e.mentions,
            all: e.all,
            text: e.text,
          })),
        });
      },
    });

    // Keep the host's user turn open. Board changes can come from a different worktree runtime.
    async function waitForCoordinator(swarmId, member, since, mentionsOnly, signal) {
      const id = member.threadId;
      if (coordinatorWaits.has(id)) throw new Error("Coordinator is already waiting.");
      const input = new AbortController();
      const timeout = AbortSignal.timeout(stallTimeoutMs);
      const stop = AbortSignal.any([signal, input.signal, timeout]);
      const watcher = fs.watch(swarmDirOf(swarmId));
      coordinatorWaits.set(id, input);
      try {
        // Subscribe before rechecking, and stay working so mentions don't enqueue a second prompt.
        updateMember(swarmId, member.name, { state: "working", wakeMode: mentionsOnly ? "mentions" : "any" });
        for (;;) {
          stop.throwIfAborted();
          const state = getSwarm(swarmId);
          if (state.status !== "running") throw new Error("Swarm stopped.");
          const progress = evaluateSwarmProgress(state, readBoardEntries(swarmId));
          if (!progress.anyWorking || progress.allTracksDoneAndPassed ||
              checkPendingWakePosts(swarmId, member, since, mentionsOnly).length) return;
          // A single notification may cover the whole atomic rename batch.
          await once(watcher, "change", { signal: stop });
        }
      } catch (error) {
        signal.throwIfAborted();
        if (timeout.aborted) return "timeout";
        if (input.signal.reason === "steer") return "user_input";
        throw error;
      } finally {
        watcher.close();
        coordinatorWaits.delete(id);
      }
    }

    // --- Tool 4: swarm_wait ---
    host.registerTool({
      name: "swarm_wait",
      label: "Swarm Wait",
      description:
        "Return matching unread posts or wait for updates. Coordinators stay in this turn while children work. Workers end their turn on waiting.",
      promptSnippet:
        "Park as waiting at 0 tokens after posting [done]/[blocked] (returns immediately if unread matching posts already arrived).",
      parameters: {
        type: "object",
        properties: {
          since: { type: "integer", minimum: 0, description: "Board sequence number to check after (NOT seconds)." },
          mentions_only: { type: "boolean", description: "Default true (wake on @mention/@all/@#channel); false wakes on any visible post." },
        },
      },
      async execute(_callId, params, _signal, _onUpdate, ctx) {
        const { swarmId, state, member } = resolveContext(ctx);
        if (!state || !member) {
          return toolJson({ ok: false, error: "No active swarm in this session." }, { isError: true });
        }
        const mentionsOnly = params?.mentions_only !== false;
        const sinceSeq = typeof params?.since === "number" ? params.since : Number(member.lastReadSeq) || 0;
        // A child can go idle before this call. Never tell the native coordinator to end T3's turn.
        const hold = member.role === "coordinator" && ctx?.sessionID;
        if (hold) {
          const status = await waitForCoordinator(swarmId, member, sinceSeq, mentionsOnly, _signal);
          if (status) return toolJson({
            ok: true, status,
            next: status === "timeout"
              ? "Check progress and use swarm_wait again if needed. Do not end the turn while work continues."
              : "Handle the user's new instructions before continuing.",
          });
        }

        // If matching posts already arrived while we were working, deliver them immediately!
        const pending = checkPendingWakePosts(swarmId, member, sinceSeq, mentionsOnly);
        if (pending.length > 0) {
          const maxSeq = pending[pending.length - 1].seq;
          advanceReadCursor(swarmId, member.name, maxSeq);
          return toolJson({
            ok: true,
            status: "messages_ready",
            posts: pending.map((p) => ({ seq: p.seq, channel: p.channel, agent: p.agent, text: p.text, time: p.time })),
          });
        }

        // Never park @coordinator when all worker tracks are already done and verified PASS.
        if (member.role === "coordinator") {
          const entries = readBoardEntries(swarmId);
          const progress = evaluateSwarmProgress(getSwarm(swarmId), entries);
          if (progress.allTracksDoneAndPassed) {
            return toolJson({
              ok: true,
              status: "ready_to_complete",
              has_fresh_verifier_pass: true,
              next: "All worker tracks are done and verified PASS. Post [done] summary and call swarm{action:'complete'} now.",
            });
          }
          if (hold) {
            const coverage = buildCoverageNudge(state);
            return toolJson({
              ok: true, status: "review_needed",
              ...(coverage ? { coverage_nudge: coverage } : {}),
              next: "No child is working. Resolve blockers or missing verification now, or report the blocker to the user. Do not wait for a later wake.",
            });
          }
        }

        if (ctx?.workerPost) return toolJson({ ok: true, status: "no_new_messages",
          next: "Continue working or return your final reply. Do not poll." });
        const head = state.nextSeq - 1;
        updateMember(swarmId, member.name, {
          state: "waiting",
          wakeMode: mentionsOnly ? "mentions" : "any",
          waitSince: head,
          activity: "Waiting for posts",
          activityKind: "tool",
        });
        const coverageNudge = member.role === "coordinator" ? buildCoverageNudge(state) : null;
        return toolJson({
          ok: true,
          status: "waiting",
          wait_since: head,
          wake_mode: mentionsOnly ? "mentions" : "any",
          ...(coverageNudge ? { coverage_nudge: coverageNudge } : {}),
          next: coverageNudge
            ? "Unassigned plan units remain below worker cap — consider spawning workers for them first, or end your turn to wait for current workers."
            : "End your turn now without further tool calls. OpenCode resumes this session on mentions or child results.",
        });
      },
    });

    // --- Lifecycle Hooks (live activity, write/glob guards, error/quota tracking, auto-waiting) ---
    host.on("session_shutdown", () => {
      bridge.shutdown();
      for (const wait of coordinatorWaits.values()) wait.abort();
      for (const id of monitors.keys()) stopMonitor(id);
    });

    host.on("prompt", ({ sessionID, delivery }) => {
      if (delivery === "steer") coordinatorWaits.get(sessionID)?.abort("steer");
    });

    host.on("session_deleted", (_event, ctx) => {
      const { swarmId, member } = resolveContext(ctx);
      if (!member) return;
      if (member.role === "coordinator") {
        bridge.stopCli(swarmId);
        stopMonitor(swarmId);
        setSwarmStatus(swarmId, "stopped");
        stopPanelProcess(swarmDirOf(swarmId));
      } else {
        updateMember(swarmId, member.name, { state: "killed", activity: "" });
      }
    });

    host.on("agent_start", async (_event, ctx) => {
      const { swarmId, state, member } = resolveContext(ctx);
      if (state && member && member.state !== "killed") {
        updateMember(swarmId, member.name, { state: "working", lastError: "", pausedQuota: false });
      }
    });

    host.on("before_agent_start", async (event, ctx) => {
      const { swarmId, state, member } = resolveContext(ctx);
      let sectionText = "";
      if (state && state.status === "running" && member) {
        if (member.role === "coordinator") {
          ensureMonitorRunning(swarmId);
          sectionText = `${COORDINATOR_PROTOCOL}\n\nActive Swarm ID: \`${swarmId}\` ("${state.title}").`;
        } else {
          sectionText = `Active Swarm Member: @${member.name} (role: ${member.role}, swarm: ${swarmId}). Use native tools \`read_board\`, \`post_message\`, \`swarm_wait\`, \`swarm\`.`;
        }
      }
      if (sectionText && event?.systemPromptOptions?.sections) event.systemPromptOptions.sections["t3-swarm"] = sectionText;
      return sectionText;
    });

    host.on("tool_call", async (event, ctx) => {
      const { swarmId, state, member } = resolveContext(ctx);
      if (!state || !member) return;
      const toolName = event.tool || event.toolName;
      const input = event.input;
      const verdict = evaluateToolCallPolicy({
        state,
        member,
        toolName,
        input,
        cwd: ctx?.cwd || process.cwd(),
        swarmDir: swarmDirOf(swarmId),
      });
      if (verdict.block) {
        return { block: true, reason: verdict.reason };
      }
      if (member.state === "killed") return;
      if (member.role === "coordinator" && toolName === "question") {
        updateMember(swarmId, member.name, {
          state: "working", pendingQuestions: [...(member.pendingQuestions || []), event.id],
          activity: "Awaiting user answer", activityKind: "question", stepsDelta: 1,
        });
        return;
      }
      if (member.pendingQuestions?.length) return;
      const activity = summarizeToolActivity(toolName, input);
      if (activity) {
        recordActivity(swarmId, member.name, { activity, activityKind: "tool", stepsDelta: 1 });
      }
    });

    host.on("question_end", (event, ctx) => {
      const { swarmId, member } = resolveContext(ctx);
      if (!member?.pendingQuestions?.includes(event.id)) return;
      const pendingQuestions = member.pendingQuestions.filter((id) => id !== event.id);
      updateMember(swarmId, member.name, {
        pendingQuestions,
        ...(!pendingQuestions.length && { activity: "", activityKind: "" }),
      });
    });

    host.on("message_end", async (event, ctx) => {
      const msg = event?.message;
      if (msg?.role !== "assistant" || msg?.stopReason !== "error" || !msg?.errorMessage) return;
      const { swarmId, state, member } = resolveContext(ctx);
      if (!state || !member || member.state === "killed") return;
      const errText = String(msg.errorMessage).slice(0, 240);
      updateMember(swarmId, member.name, {
        lastError: errText,
        pausedQuota: QUOTA_RE.test(errText),
      });
    });

    const markIdleIfMember = async (event, ctx) => {
      const { swarmId, state, member } = resolveContext(ctx);
      if (state?.status === "running" && member && (member.state === "working" || member.pendingQuestions?.length)) {
        // Input admitted before idle stays in T3's original execution. A later wake can be invisible.
        if (event.resume && member.role === "coordinator" && !member.pendingQuestions?.length &&
            bridge.remindCoordinator && lastIdleReminder.get(swarmId) !== state.nextSeq) {
          const progress = evaluateSwarmProgress(state, readBoardEntries(swarmId));
          if (progress.allTracksDoneAndPassed || progress.anyWorking) {
            lastIdleReminder.set(swarmId, state.nextSeq);
            try {
              await bridge.remindCoordinator(member.threadId, progress.allTracksDoneAndPassed
                ? 'Verification passed. Call swarm{action:"complete"} and report the result to the user in this turn.'
                : 'Children are still working. Call swarm_wait in this turn instead of ending with a status update.');
              return;
            } catch {
              // Keep normal mention delivery available if the host rejects synthetic input.
              console.warn("Swarm coordinator reminder rejected; falling back to board wakes.");
            }
          }
        }
        updateMember(swarmId, member.name, { state: "waiting", activity: "", activityKind: "", pendingQuestions: [] });
        if (event.resume && member.lastReadSeq < state.nextSeq - 1) {
          const pending = checkPendingWakePosts(swarmId, member, member.lastReadSeq, member.wakeMode !== "any");
          if (pending.length) await wakeController.wakeMember(swarmId, member, pending[0]);
        }
      }
    };

    host.on("agent_end", markIdleIfMember);
  };
}

