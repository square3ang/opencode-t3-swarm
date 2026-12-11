import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createT3SwarmExtension } from "./index.js";
import { hasFreshVerifierPass, startStallMonitor } from "./monitor.js";
import { createT3Bridge, invokeT3Mcp } from "./t3-bridge.js";
import { createWakeController } from "./wake.js";
import { buildSwarmApiPayload } from "../scripts/panel.mjs";

function createMockPiHarness({ threadId = "thr_coord", invoke, autoPanel = false, cwd = "/repo", monitorIntervalMs = 0 }) {
  const tools = new Map();
  const commands = new Map();
  const handlers = new Map();
  const statuses = new Map();
  const notifications = [];
  const sentUserMessages = [];

  const pi = {
    registerTool(def) {
      tools.set(def.name, def);
    },
    registerCommand(name, def) {
      commands.set(name, def);
    },
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(fn);
    },
    sendUserMessage(msg) {
      sentUserMessages.push(msg);
    },
  };

  const ctx = {
    cwd,
    sessionManager: { getSessionId: () => threadId },
    ui: {
      setStatus(k, v) {
        statuses.set(k, v);
      },
      notify(msg, level) {
        notifications.push({ msg, level });
      },
    },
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

  const ext = createT3SwarmExtension({ t3Bridge, autoPanel, monitorIntervalMs });
  ext(pi);

  return {
    tools,
    commands,
    statuses,
    notifications,
    sentUserMessages,
    async callTool(name, params) {
      const def = tools.get(name);
      assert.ok(def, `tool "${name}" should be registered`);
      return def.execute("call-1", params, undefined, undefined, ctx);
    },
    async emit(event, payload = {}) {
      const list = handlers.get(event) || [];
      let last;
      for (const fn of list) last = await fn(payload, ctx);
      return last;
    },
  };
}

test("Pi extension full AGY/opencode-swarm lifecycle: plan, sharded add, auto-wake, channels, cursors, hooks, verifier guard, complete", async () => {
  const prevRoot = process.env.T3_SWARM_ROOT;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-t3-swarm-ext-"));
  process.env.T3_SWARM_ROOT = root;

  let seqCounter = 1;
  const mcpCalls = [];
  const invoke = async (name, args) => {
    mcpCalls.push({ name, args });
    if (name === "orchestrator_capabilities") {
      return { providers: [{ providerInstanceId: "claudeAgent", models: [{ id: "claude-opus-5-5" }] }] };
    }
    if (name === "delegate_task") {
      const id = seqCounter++;
      return { taskId: `tsk_${id}`, childThreadId: `thr_w${id}`, link: `[worker ${id}](t3://thread/thr_w${id})` };
    }
    if (name === "t3_thread_send") {
      return { taskId: `tsk_wake_${seqCounter++}`, threadId: args.threadId };
    }
    if (name === "task_cancel") {
      return { cancelled: true };
    }
    return { ok: true };
  };

  try {
    const coord = createMockPiHarness({ threadId: "thr_coord", invoke });
    assert.deepEqual([...coord.tools.keys()].sort(), ["post_message", "read_board", "swarm", "swarm_wait"]);

    // 1. Models & title & plan
    const models = (await coord.callTool("swarm", { action: "models" })).details;
    assert.equal(models.ok, true);
    assert.equal(models.capabilities.providers[0].providerInstanceId, "claudeAgent");

    const titled = (await coord.callTool("swarm", { action: "title", title: "Auth Overhaul", goal: "Migrate auth to PKCE" })).details;
    assert.equal(titled.ok, true);
    const swarmId = titled.swarm_id;

    const planned = (await coord.callTool("swarm", { action: "plan", tasks: ["Backend PKCE", "Frontend login", "E2E tests"] })).details;
    assert.equal(planned.ok, true);
    assert.equal(planned.units.length, 3);

    // 2. Spawn sharded workers + a verifier
    const added = (
      await coord.callTool("swarm", {
        action: "add",
        name: "dev",
        workspace: "share",
        tasks: ["Backend PKCE", "Frontend login"],
        task_ids: [1],
        brief: "Implement PKCE slice",
        allow_helpers: true,
      })
    ).details;
    assert.equal(added.ok, true);
    assert.deepEqual(
      added.spawned.map((s) => s.name),
      ["dev-1", "dev-2"],
    );
    assert.equal(added.spawned[0].isolation, "worktree");
    // Unassigned plan units trigger explicit [coverage] nudge
    assert.match(added.coverage_nudge, /\[coverage\].*2 unit\(s\) unassigned/);

    // Coordinator swarm_wait also reports coverage_nudge while unassigned units remain
    const coordWait = (await coord.callTool("swarm_wait", { mentions_only: true })).details;
    assert.match(coordWait.coverage_nudge, /\[coverage\]/);

    const verifierAdded = (
      await coord.callTool("swarm", {
        action: "add",
        name: "verifier",
        role: "verifier",
        workspace: "share", // Verifier must still be coerced to shared checkout!
        brief: "Verify PKCE diff",
      })
    ).details;
    assert.equal(verifierAdded.ok, true);
    assert.equal(verifierAdded.spawned[0].isolation, "shared");

    // 3. Spin up worker harnesses bound by their childThreadIds (simulating real T3 delegated Pi threads!)
    const dev1 = createMockPiHarness({ threadId: added.spawned[0].threadId, invoke });
    const dev2 = createMockPiHarness({ threadId: added.spawned[1].threadId, invoke });
    const verifier = createMockPiHarness({ threadId: verifierAdded.spawned[0].threadId, invoke });

    // Lifecycle hooks: tool_call updates live activity & steps; agent_end marks waiting!
    await dev1.emit("tool_call", { toolName: "edit_file", input: { Path: "/repo/src/auth.ts" } });
    await dev2.emit("agent_end"); // dev-2 sleeps as waiting
    await verifier.emit("agent_end"); // verifier sleeps as waiting

    // Create a private channel #api and subscribe dev-1 + dev-2 (NOT verifier unless global)
    const chCreated = (
      await coord.callTool("swarm", { action: "channel", op: "create", channel: "api", topic: "API contract", members: ["dev-1", "dev-2"] })
    ).details;
    assert.equal(chCreated.ok, true);

    // 4. dev-1 posts mentioning @dev-2 (waiting) and @verifier (waiting, role=verifier)
    const posted = (
      await dev1.callTool("post_message", {
        channel: "api",
        body: "@dev-2 /v2/token ready. @verifier please verify #4",
      })
    ).details;
    assert.equal(posted.ok, true);

    // Verify automatic t3_thread_send woke @dev-2, while @verifier wasn't subscribed to #api
    const dev2Wake = posted.wakes.find((w) => w.name === "dev-2");
    assert.equal(dev2Wake.status, "woken");
    assert.equal(dev2Wake.threadId, added.spawned[1].threadId);
    assert.ok(mcpCalls.some((c) => c.name === "t3_thread_send" && c.args.threadId === added.spawned[1].threadId));

    // When coord mentions @verifier on main, wake controller wakes the existing @verifier via t3_thread_send!
    const verPost = (await coord.callTool("post_message", { body: "@verifier re-check PKCE" })).details;
    const verWake = verPost.wakes.find((w) => w.name === "verifier");
    assert.equal(verWake.status, "woken");
    assert.ok(mcpCalls.some((c) => c.name === "t3_thread_send" && c.args.threadId === verifierAdded.spawned[0].threadId));
    await verifier.emit("agent_end"); // return verifier to waiting for step 10b

    // 5. dev-1 calls swarm_wait when no unread mentions -> parks as waiting
    const waited = (await dev1.callTool("swarm_wait", { mentions_only: true })).details;
    assert.equal(waited.status, "waiting");

    // 6. dev-1 spawns a helper and kills ONLY its own helper (cannot kill dev-2!)
    const helperRes = (
      await dev1.callTool("swarm", { action: "add", name: "dev1-test", brief: "Write unit tests" })
    ).details;
    assert.equal(helperRes.ok, true);

    const illegalKill = (await dev1.callTool("swarm", { action: "kill", name: "dev-2" })).details;
    assert.equal(illegalKill.ok, false);
    assert.match(illegalKill.error, /Permission denied/);

    const okKill = (await dev1.callTool("swarm", { action: "kill", name: "dev1-test" })).details;
    assert.equal(okKill.ok, true);

    // 7. Quota error tracking via message_end hook surfaces in panel.mjs systemAttention!
    await dev2.emit("message_end", {
      message: { role: "assistant", stopReason: "error", errorMessage: "HTTP 429 RESOURCE_EXHAUSTED quota" },
    });

    // 8. Check panel.mjs /api/swarm payload reflects live activity, steps, unread, channels, plan, systemAttention!
    const apiSnap = buildSwarmApiPayload(swarmId);
    assert.equal(apiSnap.title, "Auth Overhaul");
    assert.equal(apiSnap.plan.goal, "Migrate auth to PKCE");
    assert.ok(apiSnap.channels.some((c) => c.name === "api"));
    const dev1Snap = apiSnap.members.find((m) => m.name === "dev-1");
    assert.equal(dev1Snap.steps, 1);
    assert.equal(dev1Snap.status, "waiting");
    assert.ok(apiSnap.systemAttention.some((a) => a.member === "dev-2" && a.kind === "quota"));

    // 9. read_board advances cursor
    const read1 = (await dev1.callTool("read_board", { since: 0 })).details;
    assert.equal(read1.ok, true);
    assert.ok(read1.posts.length >= 4);
    const afterReadSnap = buildSwarmApiPayload(swarmId);
    assert.equal(afterReadSnap.members.find((m) => m.name === "dev-1").unread, 0);

    // 10. before_agent_start injects coordinator protocol including sizing rules
    const sections = {};
    await coord.emit("before_agent_start", { systemPromptOptions: { sections } });
    assert.match(sections["t3-swarm"], /Swarm Coordinator/);
    assert.match(sections["t3-swarm"], /Sizing the swarm/);

    // 10b. Worker posting [done] reuses/wakes existing waiting @verifier (no duplicate verifier-2 spawned!)
    const donePost = (await dev1.callTool("post_message", { body: "[done] @coordinator Backend PKCE complete." })).details;
    assert.equal(donePost.ok, true);
    assert.equal(donePost.auto_verifier.status, "woken");
    assert.equal(donePost.auto_verifier.name, "verifier");
    // While verifier is working, another [done] does NOT spawn a duplicate verifier
    const donePost2 = (await dev2.callTool("post_message", { body: "[done] @coordinator Frontend login complete." })).details;
    assert.equal(donePost2.auto_verifier.status, "in_progress");
    assert.equal(donePost2.auto_verifier.verifier, "verifier");

    // 11. Complete swarm cancels remaining tasks and cleans up
    const done = (await coord.callTool("swarm", { action: "complete", summary: "PKCE shipped" })).details;
    assert.equal(done.ok, true);
    assert.equal(done.cleanup.removed, true);
    assert.equal(fs.existsSync(path.join(root, swarmId)), false);
  } finally {
    if (prevRoot === undefined) delete process.env.T3_SWARM_ROOT;
    else process.env.T3_SWARM_ROOT = prevRoot;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("t3-bridge invokes T3 Code Streamable HTTP MCP (JSON + SSE + session re-init)", async () => {
  let initCount = 0;
  let activeSession = "";
  let failNextOnce = false;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      assert.equal(req.headers.authorization, "Bearer test-token");
      assert.equal(req.headers["mcp-protocol-version"], "2025-06-18");
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));

      if (body.method === "initialize") {
        initCount += 1;
        activeSession = `sess-${initCount}`;
        res.writeHead(200, {
          "content-type": "application/json",
          "mcp-session-id": activeSession,
        });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18" } }));
        return;
      }
      if (body.method === "notifications/initialized") {
        res.writeHead(202);
        res.end();
        return;
      }
      if (body.method === "tools/call") {
        if (failNextOnce) {
          failNextOnce = false;
          res.writeHead(404, { "content-type": "text/plain" });
          res.end("session expired");
          return;
        }
        assert.equal(req.headers["mcp-session-id"], activeSession);
        if (body.params.name === "orchestrator_capabilities") {
          // Return SSE payload to verify text/event-stream parsing
          res.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": activeSession });
          const payload = {
            jsonrpc: "2.0",
            id: body.id,
            result: {
              content: [{ type: "text", text: JSON.stringify({ providers: [{ providerInstanceId: "pi" }] }) }],
              structuredContent: { providers: [{ providerInstanceId: "pi" }] },
            },
          };
          res.end(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
          return;
        }
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": activeSession });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              content: [{ type: "text", text: JSON.stringify({ taskId: "tsk_http", childThreadId: "thr_http" }) }],
            },
          }),
        );
      }
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const env = {
    T3_MCP_URL: `http://127.0.0.1:${port}/mcp`,
    T3_MCP_BEARER_TOKEN: "test-token",
    T3CODE_THREAD_ID: "thr_main",
  };

  try {
    const bridge = createT3Bridge({ env });
    assert.equal(bridge.isAvailable(), true);

    const caps = await bridge.getCapabilities();
    assert.equal(caps.providers[0].providerInstanceId, "pi");
    assert.equal(initCount, 1);

    // Simulate expired session -> must re-initialize and succeed
    failNextOnce = true;
    const delegated = await bridge.delegateTask({ task: "hello", isolation: "shared" });
    assert.equal(delegated.taskId, "tsk_http");
    assert.equal(delegated.childThreadId, "thr_http");
    assert.equal(initCount, 2);

    // Direct invokeT3Mcp works too
    const raw = await invokeT3Mcp("orchestrator_capabilities", {}, { env });
    assert.equal(raw.providers[0].providerInstanceId, "pi");
    assert.equal(initCount, 2);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("parallel swarm calls open only one panel server and workers do not re-open it", async () => {
  const prevRoot = process.env.T3_SWARM_ROOT;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-t3-swarm-panel-dedup-"));
  process.env.T3_SWARM_ROOT = root;

  let seq = 1;
  const previewCalls = [];
  const invoke = async (name, args) => {
    if (name === "preview_open") {
      previewCalls.push(args.port);
      return { ok: true };
    }
    if (name === "delegate_task") {
      const id = seq++;
      return { taskId: `tsk_${id}`, childThreadId: `thr_w${id}`, link: `[w${id}](t3://thread/thr_w${id})` };
    }
    return { ok: true };
  };

  try {
    const coord = createMockPiHarness({ threadId: "thr_coord_dedup", invoke, autoPanel: true });

    // Parallel title + plan + 2 adds in the same turn must spawn ONLY 1 panel and call preview_open ONCE.
    const [rTitle, rPlan, rAdd1, rAdd2] = await Promise.all([
      coord.callTool("swarm", { action: "title", title: "Parallel Panel Test", goal: "Dedup panel" }),
      coord.callTool("swarm", { action: "plan", tasks: ["Unit A", "Unit B"] }),
      coord.callTool("swarm", { action: "add", name: "w-a", brief: "Do A", allow_helpers: true }),
      coord.callTool("swarm", { action: "add", name: "w-b", brief: "Do B" }),
    ]);

    assert.equal(rTitle.details.ok, true);
    assert.equal(rPlan.details.ok, true);
    assert.equal(rAdd1.details.ok, true);
    assert.equal(rAdd2.details.ok, true);

    const swarmId = rTitle.details.swarm_id;
    const ports = [rTitle, rPlan, rAdd1, rAdd2].map((r) => r.details.panel?.port).filter(Boolean);
    assert.ok(ports.length >= 1);
    assert.equal(new Set(ports).size, 1, "all parallel calls must share the single panel port");
    assert.equal(previewCalls.length, 1, `expected 1 preview_open call, got ${previewCalls.length}`);

    const pidBefore = fs.readFileSync(path.join(root, swarmId, "panel.pid"), "utf8").trim();

    // A worker spawning a helper must NOT open a panel or call preview_open.
    const workerA = createMockPiHarness({ threadId: rAdd1.details.spawned[0].threadId, invoke, autoPanel: true });
    const helperRes = (await workerA.callTool("swarm", { action: "add", name: "w-a-helper", brief: "Subtask" })).details;
    assert.equal(helperRes.ok, true);
    assert.equal(helperRes.panel, undefined);
    assert.equal(previewCalls.length, 1);

    // Explicit swarm{action:"panel"} reuses the SAME server PID/port and re-opens Preview.
    const reopened = (await coord.callTool("swarm", { action: "panel" })).details;
    assert.equal(reopened.ok, true);
    assert.equal(reopened.panel.port, ports[0]);
    assert.equal(reopened.panel.reused, true);
    assert.equal(reopened.panel.previewOpened, true);
    assert.equal(previewCalls.length, 2);
    assert.equal(fs.readFileSync(path.join(root, swarmId, "panel.pid"), "utf8").trim(), pidBefore);

    // Complete stops the panel cleanly.
    const done = (await coord.callTool("swarm", { action: "complete", summary: "done" })).details;
    assert.equal(done.ok, true);
    assert.equal(done.cleanup.panelStopped, true);
  } finally {
    if (prevRoot === undefined) delete process.env.T3_SWARM_ROOT;
    else process.env.T3_SWARM_ROOT = prevRoot;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("tool_call write/glob enforcement, track_status + PASS coordinator wake, and stall monitor", async () => {
  const prevRoot = process.env.T3_SWARM_ROOT;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-t3-swarm-policy-monitor-"));
  process.env.T3_SWARM_ROOT = root;

  let seq = 1;
  const mcpCalls = [];
  const invoke = async (name, args) => {
    mcpCalls.push({ name, args });
    if (name === "delegate_task") {
      const id = seq++;
      return { taskId: `tsk_${id}`, childThreadId: `thr_m${id}`, link: `[m${id}](t3://thread/thr_m${id})` };
    }
    if (name === "t3_thread_send") {
      return { taskId: `tsk_wake_${seq++}`, threadId: args.threadId };
    }
    return { ok: true };
  };

  try {
    const coord = createMockPiHarness({ threadId: "thr_coord_pm", invoke, cwd: "/repo" });
    const titled = (await coord.callTool("swarm", { action: "title", title: "Policy & Monitor" })).details;
    const swarmId = titled.swarm_id;

    // 1. Spawn two shared-checkout workers with disjoint owned_globs + a narrator + a monitor
    const wA = (
      await coord.callTool("swarm", {
        action: "add",
        name: "auth",
        workspace: "inherit",
        owned_globs: ["src/auth/**"],
        brief: "Update auth",
      })
    ).details.spawned[0];
    const wB = (
      await coord.callTool("swarm", {
        action: "add",
        name: "ui",
        workspace: "inherit",
        owned_globs: ["src/ui/**"],
        brief: "Update UI",
      })
    ).details.spawned[0];
    const nar = (
      await coord.callTool("swarm", { action: "add", name: "narrator", role: "narrator", brief: "Render view" })
    ).details.spawned[0];
    const mon = (
      await coord.callTool("swarm", { action: "add", name: "watcher", role: "monitor", brief: "Watch stalls" })
    ).details.spawned[0];

    const auth = createMockPiHarness({ threadId: wA.threadId, invoke, cwd: "/repo" });
    const ui = createMockPiHarness({ threadId: wB.threadId, invoke, cwd: "/repo" });
    const narrator = createMockPiHarness({ threadId: nar.threadId, invoke, cwd: "/repo" });
    const watcher = createMockPiHarness({ threadId: mon.threadId, invoke, cwd: "/repo" });

    // Shared-checkout owned_globs enforcement
    const crossEdit = await ui.emit("tool_call", { toolName: "edit", input: { path: "/repo/src/auth/login.ts" } });
    assert.equal(crossEdit?.block, true);
    assert.match(crossEdit.reason, /owned by @auth/);

    const outsideEdit = await ui.emit("tool_call", { toolName: "write", input: { path: "/repo/README.md" } });
    assert.equal(outsideEdit?.block, true);
    assert.match(outsideEdit.reason, /outside @ui's owned_globs/);

    const allowedEdit = await ui.emit("tool_call", { toolName: "edit", input: { path: "/repo/src/ui/App.tsx" } });
    assert.equal(allowedEdit?.block, undefined);

    // Narrator: allow inside swarmDir, block outside & bash
    const narBad = await narrator.emit("tool_call", { toolName: "write", input: { path: "/repo/src/x.ts" } });
    assert.equal(narBad?.block, true);
    const narBash = await narrator.emit("tool_call", { toolName: "bash", input: { command: "ls" } });
    assert.equal(narBash?.block, true);
    const narOk = await narrator.emit("tool_call", {
      toolName: "write",
      input: { path: path.join(root, swarmId, "view.html") },
    });
    assert.equal(narOk?.block, undefined);

    // Monitor: block both write & bash
    const monBash = await watcher.emit("tool_call", { toolName: "bash", input: { command: "ls" } });
    assert.equal(monBash?.block, true);

    // 2. Track status + auto-spawn verifier + FAIL reopens track + reuse verifier + PASS wakes waiting coordinator
    const authDone = (await auth.callTool("post_message", { body: "[done] Auth updated." })).details;
    assert.equal(authDone.auto_verifier.status, "spawned");
    assert.equal(authDone.auto_verifier.name, "verifier");
    const verifier = createMockPiHarness({ threadId: authDone.auto_verifier.threadId, invoke, cwd: "/repo" });

    // Verifier is read-only for writes (blocked) but allowed to run bash tests
    const verWrite = await verifier.emit("tool_call", { toolName: "edit", input: { path: "/repo/src/auth/login.ts" } });
    assert.equal(verWrite?.block, true);
    const verLspWrite = await verifier.emit("tool_call", {
      toolName: "lsp_fix",
      input: { path: "/repo/src/auth/login.ts", write: true },
    });
    assert.equal(verLspWrite?.block, true);
    const verBash = await verifier.emit("tool_call", { toolName: "bash", input: { command: "npm test" } });
    assert.equal(verBash?.block, undefined);

    // Verifier posts FAIL to @auth -> reopens @auth trackStatus to "open"!
    await auth.emit("agent_end");
    await verifier.callTool("post_message", { body: "FAIL @auth src/auth/login.ts:12 missing nonce check" });
    let st = (await coord.callTool("swarm", { action: "status" })).details;
    assert.ok(st.open_workers.includes("auth"));
    assert.equal(st.has_fresh_verifier_pass, false);

    // Verifier sleeps; @auth fixes and posts [done], @ui posts [done] -> reuses existing @verifier (status: woken)!
    await verifier.emit("agent_end");
    const authDone2 = (await auth.callTool("post_message", { body: "[done] Fixed nonce check." })).details;
    assert.equal(authDone2.auto_verifier.status, "woken");
    assert.equal(authDone2.auto_verifier.name, "verifier");
    await auth.emit("agent_end");

    await ui.callTool("post_message", { body: "[done] UI updated." });
    await ui.emit("agent_end");

    // Coordinator parks waiting
    const coordWait1 = (await coord.callTool("swarm_wait", { mentions_only: true })).details;
    assert.equal(coordWait1.status, "waiting");

    // Verifier posts PASS WITHOUT even mentioning @coordinator -> coordinator wakes immediately via t3_thread_send!
    const passRes = (await verifier.callTool("post_message", { body: "PASS all checks green." })).details;
    assert.equal(passRes.has_fresh_verifier_pass, true);
    assert.equal(passRes.ready_to_complete, true);
    assert.ok(
      passRes.wakes.some((w) => w.name === "coordinator" && w.status === "woken"),
      "coordinator must wake immediately on all-done + PASS",
    );
    assert.ok(mcpCalls.some((c) => c.name === "t3_thread_send" && c.args.threadId === "thr_coord_pm"));

    // Coordinator calling swarm_wait now returns immediately with ready_to_complete instead of parking!
    const coordWait2 = (await coord.callTool("swarm_wait", { mentions_only: true })).details;
    assert.equal(coordWait2.status, "ready_to_complete");

    // 3. Background stall monitor: detects unanswered mention -> pings worker once -> escalates to coordinator; and nudges PASS completion
    const localCoordWakes = [];
    const monWake = createWakeController({
      t3Bridge: {
        getCurrentThreadId: () => "thr_coord_pm",
        isAvailable: () => true,
        sendThread: async (tid, message, opts) => invoke("t3_thread_send", { threadId: tid, message, ...opts }),
      },
      onCoordinatorWake: async (msg) => localCoordWakes.push(msg),
    });
    const monitor = startStallMonitor({
      getSwarmId: () => swarmId,
      wakeController: monWake,
      intervalMs: 0,
      stallTimeoutMs: 1000,
    });
    try {
      await verifier.emit("agent_end");
      await coord.emit("agent_end");

      // Tick when all done + PASS and idle > stallTimeoutMs -> nudges @coordinator locally via onCoordinatorWake
      const futureNow = Date.now() + 5000;
      const tick1 = await monitor.runTick(futureNow);
      assert.equal(tick1.action, "nudged");
      assert.match(tick1.post.text, /@coordinator \[stall\].*complete/);
      assert.equal(localCoordWakes.length, 1);

      // Reopen @auth with an unanswered mention from @ui, sleep both, and verify escalation
      await ui.callTool("post_message", { body: "@auth please confirm token format" });
      await auth.emit("agent_end");
      await ui.emit("agent_end");
      // Make auth open again via FAIL from verifier
      await verifier.callTool("post_message", { body: "FAIL @auth re-check token format" });
      await verifier.emit("agent_end");
      await auth.emit("agent_end");

      const tick2 = await monitor.runTick(Date.now() + 10_000);
      assert.equal(tick2.action, "nudged");
      assert.match(tick2.post.text, /^@auth \[stall\]/);
      assert.ok(tick2.wakes.some((w) => w.name === "auth" && w.status === "woken"));

      // If @auth still doesn't answer and goes back to waiting, next tick escalates to @coordinator!
      await auth.emit("agent_end");
      await coord.emit("agent_end");
      const tick3 = await monitor.runTick(Date.now() + 20_000);
      assert.equal(tick3.action, "nudged");
      assert.match(tick3.post.text, /^@coordinator \[stall\] @auth has not answered/);
    } finally {
      monitor.stop();
    }

    assert.equal(hasFreshVerifierPass([{ seq: 1, agent: "verifier", text: "PASS" }], {}), true);
    assert.equal(
      hasFreshVerifierPass(
        [
          { seq: 1, agent: "verifier", text: "PASS" },
          { seq: 2, agent: "auth", text: "[fixed] extra change" },
        ],
        {},
      ),
      false,
    );

    await coord.callTool("swarm", { action: "complete", summary: "all verified" });
  } finally {
    if (prevRoot === undefined) delete process.env.T3_SWARM_ROOT;
    else process.env.T3_SWARM_ROOT = prevRoot;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
