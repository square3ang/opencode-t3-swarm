// Automatic @mention / @all / @#channel wake controller (adapted from opencode-swarm/src/wake.ts)
// Wake the same OpenCode child or coordinator session; never poll.

import { ALL, MAIN, channelOf, effectiveChannels } from "../scripts/channels.mjs";
import { advanceReadCursor, getSwarm, readPosts, updateMember } from "./store.js";

export function resolveWakeTargets(state, post) {
  const sender = String(post.agent || "").toLowerCase();
  const postChan = channelOf(post);
  const directSet = new Set((post.mentions || []).map((x) => String(x).toLowerCase()));
  const chanMentions = new Set(
    (post.channel_mentions || [])
      .map((x) => String(x).toLowerCase())
      .filter((c) => state.channels?.[c] && !state.channels[c].archived),
  );
  const isAll = Boolean(post.all);

  const targets = [];
  for (const m of Object.values(state.roster)) {
    if (m.name === sender) continue;
    if (m.state === "killed") continue;
    // Only the leading addressee should act on a monitor escalation.
    if (sender === "monitor" && post.kind === "nudge" && !post.text.startsWith(`@${m.name} `)) continue;
    // The coordinator opts into broadcasts only by explicitly waiting for any post.
    if (m.role === "coordinator") {
      if (directSet.has("coordinator") || m.wakeMode === "any") targets.push(m);
      continue;
    }

    const eff = effectiveChannels(m.role, m.channels, m.name);
    const seesChannel = postChan === MAIN || eff.includes(ALL) || eff.includes(postChan);
    if (!seesChannel) continue;

    const addressed =
      directSet.has(m.name) ||
      isAll ||
      [...chanMentions].some((c) => eff.includes(ALL) || eff.includes(c)) ||
      m.wakeMode === "any";

    if (addressed) targets.push(m);
  }
  return targets;
}

export function checkPendingWakePosts(swarmId, member, sinceSeq, mentionsOnly = true) {
  const { entries, state } = readPosts(swarmId, {
    viewerName: member.name,
    since: sinceSeq,
    mentionsOnly,
    advanceCursor: false,
    tail: 0,
  });
  // Initial briefs already arrive in the child's first prompt.
  return entries.filter((e) => !e.control && e.kind !== "brief" && e.agent !== member.name &&
    ((!mentionsOnly && e.kind !== "nudge") || resolveWakeTargets(state, e).some((m) => m.name === member.name))).slice(0, 50);
}

export function createWakeController({ t3Bridge, bridge = t3Bridge, onCoordinatorWake } = {}) {
  async function wakeMember(swarmId, member, triggerPost, { extraNote = "" } = {}) {
    // Sending to a previous recipient may have yielded to another poster or a kill.
    const state = getSwarm(swarmId);
    member = state.roster[member.name];
    if (state.status !== "running" || !member) return { status: "skipped", reason: "inactive" };
    if (member.state === "killed") {
      return { name: member.name, status: "skipped", reason: "killed" };
    }

    const effectiveWakeSeq = Math.max(Number(member.lastReadSeq) || 0, Number(member.lastWakeSeq) || 0);
    if (triggerPost && effectiveWakeSeq >= triggerPost.seq) {
      return { name: member.name, status: "already_delivered", seq: effectiveWakeSeq };
    }

    if (member.state === "working" || member.pendingQuestions?.length) {
      if (member.role === "worker" && !member.pendingQuestions?.length && triggerPost &&
          member.threadId?.startsWith("thread:delegated-task:") &&
          bridge.steerMember?.(member.threadId)) {
        return { name: member.name, status: "steer_pending", threadId: member.threadId };
      }
      return { name: member.name, status: "busy", threadId: member.threadId };
    }

    const isLocalCoordinator =
      member.role === "coordinator" &&
      typeof onCoordinatorWake === "function" &&
      (!member.threadId || !bridge?.getCurrentThreadId?.() || member.threadId === bridge.getCurrentThreadId());
    if (!isLocalCoordinator && (!member.threadId || !bridge?.sendThread)) {
      return { name: member.name, status: "no_thread", reason: "missing OpenCode session" };
    }

    // Channel-isolated unread feed (no cross-channel leaks).
    const { entries } = readPosts(swarmId, {
      viewerName: member.name,
      since: effectiveWakeSeq,
      tail: 0,
      advanceCursor: false,
    });
    // Keep the triggering instruction even if a burst of unrelated posts followed it.
    const trigger = entries.findIndex((p) => p.seq === triggerPost?.seq);
    const posts = trigger >= 0 && trigger < entries.length - 25 ? entries.slice(trigger, trigger + 25) : entries.slice(-25);
    if (posts.length === 0 && !extraNote) {
      return { name: member.name, status: "no_visible_posts" };
    }

    const lastSeq = posts.length > 0 ? posts[posts.length - 1].seq : triggerPost?.seq || effectiveWakeSeq;
    const cli = (member.threadId?.startsWith("cli:") || member.threadId?.startsWith("thread:delegated-task:"));
    const feed = cli ? "" : posts
      .map((p) => `[#${p.seq} #${channelOf(p)}] @${p.agent}:\n${p.text}`)
      .join("\n\n");

    const promptText = cli ? extraNote : [
      `[SWARM BOARD WAKE-UP for @${member.name} — Swarm ${swarmId}]`,
      ...(feed ? [`New board traffic:`, feed] : []),
      ...(extraNote ? [``, extraNote] : []),
      ``,
      member.role === "coordinator"
        ? `Review the board via \`read_board\`, coordinate next steps, or call \`swarm{action:"complete"}\` once verified PASS.`
        : `Act on your assignment and report via \`post_message\`, then call \`swarm_wait\` when idle.`,
    ].join("\n");

    updateMember(swarmId, member.name, {
      state: "working", lastError: "",
      ...(cli && member.role === "worker" ? { trackStatus: "open" } : {}),
    });
    try {
      let sent = {};
      if (isLocalCoordinator) {
        await onCoordinatorWake(promptText);
      } else if (cli) {
        sent = await bridge.sendThread(member.threadId, promptText, posts);
      } else {
        sent = await bridge.sendThread(member.threadId, promptText);
      }
      // A fast session can already be idle again when prompt admission returns.
      updateMember(swarmId, member.name, {
        ...(sent?.taskId ? { taskId: sent.taskId } : {}),
        lastWakeSeq: lastSeq,
      });
      if (lastSeq > 0) advanceReadCursor(swarmId, member.name, lastSeq);
      return {
        name: member.name,
        status: "woken",
        threadId: member.threadId,
        taskId: sent?.taskId || "",
        throughSeq: lastSeq,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Roll back to waiting so the member is not stuck in `working` and coordinator can deliver.
      updateMember(swarmId, member.name, { state: "waiting", lastError: msg });
      return { name: member.name, status: "wake_failed", threadId: member.threadId, error: msg };
    }
  }

  async function notifyAfterPost(swarmId, state, post) {
    if (state.status !== "running") return [];
    const targets = resolveWakeTargets(state, post);
    const results = [];
    for (const target of targets) {
      results.push(await wakeMember(swarmId, target, post));
    }
    return results;
  }

  return { wakeMember, notifyAfterPost };
}
