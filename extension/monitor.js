// Background stall monitor and track/verification state evaluator
// (adapted from opencode-swarm/src/monitor.ts).

import { countWorkerSlots, DEFAULT_MAX_WORKERS } from "./policy.js";
import {
  appendPost,
  computeUnassignedUnits,
  getSwarm,
  readBoardEntries,
  updateMonitorNudge,
  verifierVerdict,
} from "./store.js";

export const DEFAULT_MONITOR_INTERVAL_MS = 30_000;
export const DEFAULT_STALL_TIMEOUT_MS = 180_000;

export function isVerifierAuthor(authorName, member) {
  const name = String(authorName || "").toLowerCase();
  if (member) return member.role === "verifier";
  // Legacy rows without a roster record: fall back to the name pattern.
  return name === "verifier" || /^verifier-\d+$/i.test(name);
}

/**
 * Walk board entries newest-first to determine whether a fresh verifier PASS
 * covers all worker activity (any newer worker post or verifier FAIL invalidates it).
 */
export function hasFreshVerifierPass(entries, roster = {}) {
  for (let i = entries.length - 1; i >= 0; i--) {
    const post = entries[i];
    if (!post || post.control) continue;
    const author = String(post.agent || post.from || "").toLowerCase();
    const text = String(post.text ?? post.body ?? "");
    const member = roster[author];
    if (isVerifierAuthor(author, member)) {
      const verdict = verifierVerdict(text);
      if (verdict === "FAIL") return false;
      if (verdict === "PASS") {
        // A CLI recheck may be interrupted, blocked or return only partial evidence.
        if ((member?.threadId?.startsWith("cli:") || member?.threadId?.startsWith("thread:delegated-task:")) &&
            (member.lastWakeSeq > post.seq || member.lastError || member.state === "killed")) return false;
        return true;
      }
      continue;
    }
    if (["coordinator", "monitor", "narrator"].includes(member?.role || author)) continue;
    return false;
  }
  return false;
}

/**
 * Board-truth check for an unanswered @mention: returns the newest waiting/stopped
 * non-coordinator member whose latest @mention post has seq > its lastPostSeq.
 */
export function findUnansweredMentionTarget(members, entries) {
  const latestPostSeqByAuthor = new Map();
  for (const p of entries) {
    if (!p || p.control) continue;
    const author = String(p.agent || "").toLowerCase();
    if (author === "monitor" || author === "narrator") continue;
    const seq = Number(p.seq) || 0;
    latestPostSeqByAuthor.set(author, Math.max(latestPostSeqByAuthor.get(author) ?? 0, seq));
  }

  const candidates = members.filter(
    (m) =>
      m.role !== "coordinator" &&
      m.role !== "monitor" &&
      m.role !== "narrator" &&
      (m.state === "waiting" || m.state === "stopped"),
  );
  if (candidates.length === 0) return null;

  for (let i = entries.length - 1; i >= 0; i--) {
    const p = entries[i];
    if (!p || p.control) continue;
    const author = String(p.agent || "").toLowerCase();
    if (author === "monitor" || author === "narrator") continue;
    const mentions = Array.isArray(p.mentions) ? p.mentions : [];
    if (mentions.length === 0) continue;

    for (const m of candidates) {
      if (author === m.name) continue;
      const isMentioned = mentions.includes(m.name) || (m.group && mentions.includes(m.group));
      if (!isMentioned) continue;
      const memberLastPostSeq = Math.max(Number(m.lastPostSeq) || 0, latestPostSeqByAuthor.get(m.name) ?? 0);
      if ((Number(p.seq) || 0) > memberLastPostSeq) {
        return { member: m, mentionPost: p };
      }
    }
  }
  return null;
}

export function evaluateSwarmProgress(state, entries) {
  const members = Object.values(state.roster || {}).filter((m) => m.state !== "killed");
  const workers = members.filter((m) => m.role === "worker");
  const openWorkers = workers.filter((m) => (m.trackStatus || "open") !== "done");
  const doneWorkers = workers.filter((m) => (m.trackStatus || "open") === "done");
  const liveVerifier = members.find((m) => m.role === "verifier") || null;
  const unassignedUnits = computeUnassignedUnits(state);
  const hasPass = hasFreshVerifierPass(entries, state.roster);
  const anyWorking = members.some((m) => m.role !== "coordinator" && m.state === "working");
  const anyWorkerWorking = workers.some((w) => w.state === "working");
  const allTracksDoneAndPassed =
    workers.length > 0 && openWorkers.length === 0 && unassignedUnits.length === 0 && !anyWorkerWorking && hasPass;

  return {
    members,
    workers,
    openWorkers,
    doneWorkers,
    liveVerifier,
    unassignedUnits,
    hasPass,
    anyWorking,
    allTracksDoneAndPassed,
  };
}

export function startStallMonitor({
  getSwarmId,
  checkPanel,
  wakeController,
  intervalMs = DEFAULT_MONITOR_INTERVAL_MS,
  stallTimeoutMs = DEFAULT_STALL_TIMEOUT_MS,
  maxWorkers = DEFAULT_MAX_WORKERS,
}) {
  let inFlight = false;
  const lastCoverage = new Map();
  const pingedUnanswered = new Map();

  async function runTick(nowMs = Date.now()) {
    if (inFlight) return { action: "skipped", reason: "in_flight" };
    const swarmId = getSwarmId();
    if (!swarmId) return { action: "skipped", reason: "no_swarm" };

    inFlight = true;
    try {
      let state;
      try {
        state = getSwarm(swarmId);
      } catch {
        return { action: "skipped", reason: "not_found" };
      }
      if (!state || state.status !== "running") {
        lastCoverage.delete(swarmId);
        pingedUnanswered.delete(swarmId);
        return { action: "skipped", reason: "not_running" };
      }

      checkPanel?.();
      if (state.roster.coordinator?.pendingQuestions?.length) {
        return { action: "skipped", reason: "awaiting_user" };
      }
      const entries = readBoardEntries(swarmId);
      const progress = evaluateSwarmProgress(state, entries);
      const nonCoord = progress.members.filter((m) => m.role !== "coordinator");
      if (nonCoord.length === 0) return { action: "skipped", reason: "no_workers" };

      // If any member is working and active within stallTimeoutMs, wait.
      const workingMembers = progress.members.filter((m) => m.state === "working");
      if (workingMembers.length > 0) {
        const anyStuck = workingMembers.some((m) => nowMs - Date.parse(m.updatedAt) >= stallTimeoutMs);
        if (!anyStuck) return { action: "skipped", reason: "working" };
      }

      const latestPost = entries.length > 0 ? entries[entries.length - 1] : null;
      // Replies like "still waiting" must not buy another three nudges.
      const progressKey = JSON.stringify([
        progress.workers.map((w) => [w.name, w.trackStatus]),
        progress.unassignedUnits, progress.liveVerifier?.name, progress.hasPass,
      ]);
      const nudgeCount = state.monitorProgressKey === progressKey ? state.monitorNudgeCount : 0;
      if (nudgeCount >= 3) {
        return { action: "skipped", reason: "nudge_cap_reached" };
      }

      const lastActivityMs = Math.max(
        Date.parse(latestPost?.time || state.createdAt) || 0,
        ...progress.members.map((m) => Date.parse(m.updatedAt) || 0),
      );
      if (nowMs - lastActivityMs < stallTimeoutMs) {
        return { action: "skipped", reason: "not_stalled" };
      }

      // Compute latest non-monitor/narrator movement sequence for coverage dedup.
      let movementSeq = 0;
      for (let i = entries.length - 1; i >= 0; i--) {
        const p = entries[i];
        if (!p || p.control) continue;
        if (p.agent === "monitor" || p.agent === "narrator") continue;
        movementSeq = Number(p.seq) || 0;
        break;
      }

      const prevCoverage = lastCoverage.get(swarmId);
      const coverageDue =
        progress.unassignedUnits.length >= 3 &&
        !progress.anyWorking &&
        (prevCoverage === undefined ||
          movementSeq > prevCoverage.seq ||
          progress.unassignedUnits.length > prevCoverage.open);

      const unanswered = !coverageDue ? findUnansweredMentionTarget(progress.members, entries) : null;
      const actionableUnanswered =
        unanswered &&
        ((unanswered.member.trackStatus || "open") === "open" ||
          (unanswered.member.role === "verifier" && !progress.hasPass))
          ? unanswered
          : null;

      let nudgeMessage;
      if (coverageDue) {
        lastCoverage.set(swarmId, { seq: movementSeq, open: progress.unassignedUnits.length });
        const activeWorkers = countWorkerSlots(state);
        if (activeWorkers >= maxWorkers) {
          nudgeMessage = `@coordinator [coverage] ${progress.unassignedUnits.length} unit(s) unassigned and worker cap ${maxWorkers} is reached. Finish current tracks so units free, or group remaining units.`;
        } else {
          nudgeMessage = `@coordinator [coverage] ${progress.unassignedUnits.length} unit(s) unassigned, ${activeWorkers} worker(s) live (cap ${maxWorkers}). Spawn one worker per unit, group units via add{task_ids:[...]}, or shard with add{tasks}.`;
        }
      } else if (actionableUnanswered) {
        const prev = pingedUnanswered.get(swarmId);
        const alreadyPinged =
          prev &&
          prev.memberName === actionableUnanswered.member.name &&
          prev.mentionSeq === actionableUnanswered.mentionPost.seq;
        if (alreadyPinged) {
          pingedUnanswered.delete(swarmId);
          nudgeMessage = `@coordinator [stall] @${actionableUnanswered.member.name} has not answered #${actionableUnanswered.mentionPost.seq} after a monitor nudge (${actionableUnanswered.member.pausedQuota ? "paused_quota" : actionableUnanswered.member.state}). Intervene, reassign, or kill & respawn.`;
        } else {
          pingedUnanswered.set(swarmId, {
            memberName: actionableUnanswered.member.name,
            mentionSeq: actionableUnanswered.mentionPost.seq,
          });
          nudgeMessage = `@${actionableUnanswered.member.name} [stall] #${actionableUnanswered.mentionPost.seq} is waiting on your reply (last_post_seq=${actionableUnanswered.member.lastPostSeq || 0}). Please respond or post [blocked] to @coordinator.`;
        }
      } else if (progress.openWorkers.length > 0) {
        const summary = progress.openWorkers
          .map((w) => `${w.name} (${w.pausedQuota ? "paused_quota" : w.state})`)
          .join(", ");
        nudgeMessage = `@coordinator [stall] All members idle >${Math.round(stallTimeoutMs / 1000)}s with open tracks: ${summary}.`;
      } else if (progress.liveVerifier && progress.liveVerifier.state === "waiting" && !progress.hasPass) {
        nudgeMessage = `@${progress.liveVerifier.name} [stall] All worker tracks are done; please verify pending work or post PASS to @coordinator.`;
      } else if (!progress.hasPass) {
        nudgeMessage = progress.liveVerifier
          ? `@coordinator [stall] Swarm '${swarmId}' is idle with all tracks done, but verification is incomplete: @${progress.liveVerifier.name} (${progress.liveVerifier.state}) has not posted PASS.`
          : `@coordinator [stall] Swarm '${swarmId}' is idle with all tracks done, but no live verifier exists. Spawn @verifier and wait for PASS before completing.`;
      } else {
        nudgeMessage = `@coordinator [stall] Swarm '${swarmId}' is idle with all tracks done and verified PASS; call swarm{action:"complete"} when ready.`;
      }

      const { entry: nudgePost, state: freshState } = appendPost(swarmId, {
        from: "monitor",
        channel: "main",
        text: nudgeMessage,
        kind: "nudge",
      });
      updateMonitorNudge(swarmId, nudgePost.seq, nudgeCount + 1, progressKey);
      const wakes = await wakeController.notifyAfterPost(swarmId, freshState, nudgePost);
      return { action: "nudged", post: nudgePost, wakes };
    } finally {
      inFlight = false;
    }
  }

  const timer =
    intervalMs > 0
      ? setInterval(() => {
          void runTick().catch(() => {});
        }, intervalMs)
      : null;
  timer?.unref?.();

  return {
    runTick,
    stop() {
      if (timer) clearInterval(timer);
      lastCoverage.clear();
      pingedUnanswered.clear();
    },
  };
}
