import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createT3SwarmExtension } from "./index.js";
import { appendPost } from "./store.js";

function createMockPiHarness({ threadId = "thr_coord", invoke, autoPanel = false, cwd = "/repo", monitorIntervalMs = 0 }) {
  const tools = new Map();
  const pi = {
    registerTool(def) {
      tools.set(def.name, def);
    },
    registerCommand() {},
    on() {},
    sendUserMessage() {},
  };
  const ctx = {
    cwd,
    sessionManager: { getSessionId: () => threadId },
    ui: { setStatus() {}, notify() {} },
  };
  const t3Bridge = {
    getCurrentThreadId: () => threadId,
    isAvailable: () => true,
    getCapabilities: async () => invoke("orchestrator_capabilities", {}),
    delegateTask: async (args) => invoke("delegate_task", args),
    sendThread: async (tid, message, opts) => invoke("t3_thread_send", { threadId: tid, message, ...opts }),
    cancelTask: async (taskId, reason) => invoke("task_cancel", { taskId, reason }),
    openPreviewPort: async (port) => invoke("preview_open", { port }),
  };
  createT3SwarmExtension({ t3Bridge, autoPanel, monitorIntervalMs })(pi);
  return {
    async callTool(name, params) {
      const def = tools.get(name);
      assert.ok(def, `tool "${name}" should be registered`);
      return (await def.execute("call-1", params, undefined, undefined, ctx)).details;
    },
  };
}

async function withSwarm(fn) {
  const prevRoot = process.env.T3_SWARM_ROOT;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-t3-swarm-tools-"));
  process.env.T3_SWARM_ROOT = root;
  let n = 1;
  const invoke = async (name, args) => {
    if (name === "orchestrator_capabilities") return { providers: [{ providerInstanceId: "claudeAgent", models: [] }] };
    if (name === "delegate_task") {
      const id = n++;
      return { taskId: `tsk_${id}`, childThreadId: `thr_w${id}` };
    }
    if (name === "t3_thread_send") throw new Error("send exploded");
    return { ok: true };
  };
  try {
    const coord = createMockPiHarness({ invoke });
    const titled = await coord.callTool("swarm", { action: "title", title: "T", goal: "G" });
    assert.equal(titled.ok, true);
    const added = await coord.callTool("swarm", { action: "add", name: "dev", workspace: "inherit", brief: "do it" });
    assert.equal(added.ok, true);
    const dev = createMockPiHarness({ threadId: added.spawned[0].threadId, invoke });
    await fn({ coord, dev, swarmId: titled.swarm_id });
  } finally {
    if (prevRoot === undefined) delete process.env.T3_SWARM_ROOT;
    else process.env.T3_SWARM_ROOT = prevRoot;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("post_message to unknown channel fails without consuming rate-limit budget", async () => {
  await withSwarm(async ({ dev }) => {
    const bad = await dev.callTool("post_message", { body: "hi", channel: "ghost" });
    assert.equal(bad.ok, false);
    assert.match(bad.error, /ghost/);
    // 60 good posts must all fit: the failed call above must not have counted.
    for (let i = 0; i < 60; i++) {
      const r = await dev.callTool("post_message", { body: `msg ${i}` });
      assert.equal(r.ok, true, `post ${i}: ${r.error}`);
    }
    const over = await dev.callTool("post_message", { body: "one too many" });
    assert.equal(over.ok, false);
    assert.match(over.error, /rate limit/);
  });
});

test("post_message stays ok:true with warnings when wake send throws", async () => {
  await withSwarm(async ({ coord, dev }) => {
    await dev.callTool("read_board", {}); // consume the brief so swarm_wait actually parks
    const parked = await dev.callTool("swarm_wait", { mentions_only: true });
    assert.equal(parked.ok, true, JSON.stringify(parked));
    const r = await coord.callTool("post_message", { body: "@dev go" });
    assert.equal(r.ok, true);
    assert.equal(typeof r.seq, "number");
    assert.ok(r.warnings?.some((w) => /wake @dev failed: send exploded/.test(w)), JSON.stringify(r));
  });
});

test("post_message warns when @#channel addresses nobody", async () => {
  await withSwarm(async ({ coord }) => {
    const r = await coord.callTool("post_message", { body: "ping @#ghost and @#main" });
    assert.equal(r.ok, true);
    assert.deepEqual(r.warnings, ["@#ghost addressed nobody (unknown channel)"]);
  });
});

test("read_board validates and caps tail", async () => {
  await withSwarm(async ({ coord, swarmId }) => {
    for (const tail of [0, -1, 1.5]) {
      const r = await coord.callTool("read_board", { tail });
      assert.equal(r.ok, false, `tail ${tail}`);
      assert.equal(r.error, "tail must be a positive integer");
    }
    // Seed via store directly to bypass the 60/min post_message rate limit.
    for (let i = 0; i < 205; i++) appendPost(swarmId, { from: "coordinator", text: `seed ${i}`, kind: "message" });
    const r = await coord.callTool("read_board", { tail: 500, since: 0 });
    assert.equal(r.ok, true);
    assert.equal(r.posts.length, 200);
    assert.ok(r.total_matching > 200);
  });
});
