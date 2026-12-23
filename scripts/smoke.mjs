// Exercise the installed OpenCode server and its tool schemas without a hosted model.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createSwarm, addMember, readBoardEntries } from "../extension/store.js";
import { DatabaseSync } from "node:sqlite";
import { WebSocketServer } from "ws";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

const root = fs.mkdtempSync(path.resolve(".smoke-"));
const password = crypto.randomUUID();
const prompts = [];
const reports = [];
const model = http.createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const { messages, tools } = JSON.parse(Buffer.concat(chunks).toString());
  const received = (text) => messages.some((m) => m.role === "user" && typeof m.content === "string" && m.content.includes(text));
  const worker = received("You are @audit (role: worker");
  const verifier = received("You are @verifier (role: verifier");
  const results = messages.filter((m) => m.role === "tool");
  const previous = results.at(-1)?.content;
  if (previous) reports.push(previous);
  prompts.push({ worker, verifier, tools: tools?.map((t) => t.function.name) });
  const calls = [];
  const delivery = received("Test final delivery.");
  const standalone = received("Shared checkout. Assigned paths:");
  if (received("Cross board tool check.")) {
    calls.push(["read_board", {}], ["post_message", { body: "Direct worker progress", kind: "status" }], ["swarm_wait", {}]);
  } else if (received("Native T3 transport check.")) {
    calls.push(["swarm", { action: "title", title: "T3 fixture", panel: false }],
      ["swarm", { action: "add", name: "dev", brief: "Inspect offline" }], ["swarm_wait", {}]);
    if (!results.some(r => r.content.includes("PASS @coordinator"))) calls.push(["swarm_wait", {}]);
    calls.push(["swarm", { action: "complete", cleanup: false }]);
  } else if (received("You are @pilot (role: worker")) {
    await delay(250);
    calls.push(["post_message", { body: "[done] Reviewed" }]);
  } else if (delivery) {
    calls.push(
      ["swarm", { action: "add", name: "pilot", brief: "Review" }],
      ["swarm_wait", {}],
    );
    if (results.some((r) => r.content.includes('"status": "ready_to_complete"'))) {
      calls.push(["swarm", { action: "complete", summary: "Reviewed" }]);
    }
  } else if (worker) {
    calls.push(["read_board", {}], ["post_message", { body: "[done] Offline inspection complete." }]);
    if (received("SWARM BOARD WAKE-UP")) calls.push(["post_message", { body: "[done] Rechecked." }], ["swarm_wait", {}]);
  } else if (verifier) {
    calls.push(
      ["write", { path: "verifier.txt", content: "must be blocked" }],
      ["read_board", {}],
      ["post_message", { body: "PASS checked the report." }],
    );
  } else if (received("You are @lead (role: worker")) {
    calls.push(
      ["swarm", { action: "add", name: "helper", brief: "Check the board" }],
      ["post_message", { body: "[done] Delegated inspection." }],
    );
  } else if (received("You are @helper (role: worker")) {
    calls.push(["post_message", { body: "[done] Helper inspected the board." }]);
  } else {
    calls.push(
      ["swarm", { action: "title", title: "Offline", auto_verifier: false }],
      ["swarm", { action: "add", name: "audit", brief: "Inspect" }],
      ["swarm", { action: "add", name: "external", runtime: "agy", brief: "Inspect offline" }],
      ["swarm", { action: "add", name: "lead", allow_helpers: true, brief: "Ask for help" }],
    );
    if (received("Request a second inspection.")) calls.push(
      ["swarm", { action: "title", title: "Second inspection", auto_verifier: true, panel: true }],
      ["swarm", { action: "models" }],
      ["swarm", { action: "model", name: "audit", model: "fixture/missing" }],
      ["swarm", { action: "model", name: "audit", model: "fixture/review" }],
      ["post_message", { body: "@audit please recheck" }],
    );
    if (received("Ask for approval.")) calls.push(["question", { questions: [{
      header: "Review", question: "Continue?", options: [{ label: "Yes", description: "Continue review" }],
    }] }]);
    if (received("Finish the fixture.")) calls.push(["swarm", { action: "complete", cleanup: false }]);
  }
  const next = !standalone && calls[results.length];
  const delta = next ? { tool_calls: [{
    index: 0, id: `call_${prompts.length}`, type: "function",
    function: { name: next[0], arguments: JSON.stringify(next[1]) },
  }] } : { content: standalone
    ? received("You are @verifier (verifier)") ? "PASS @coordinator verified" : "[done] @coordinator checked"
    : delivery && previous?.includes('"status": "completed"') ? "Review delivered." : "Finished." };
  response.writeHead(200, { "content-type": "text/event-stream" });
  const send = (delta, finish_reason) => response.write(`data: ${JSON.stringify({
    id: "offline", model: "fixture", created: 1, object: "chat.completion.chunk",
    choices: [{ index: 0, delta, finish_reason }],
  })}\n\n`);
  send({ role: "assistant", ...delta }, null);
  send({}, next ? "tool_calls" : "stop");
  response.end("data: [DONE]\n\n");
});
model.listen(0, "127.0.0.1");
await once(model, "listening");
const config = path.join(root, "config", "opencode");
fs.mkdirSync(config, { recursive: true });
fs.writeFileSync(path.join(config, "opencode.json"), JSON.stringify({
  plugins: [{ package: path.resolve(import.meta.dirname, ".."), options: { panel: false } }],
  mcp: { servers: { "t3-code-1234567890abcdef": { type: "local", command: [process.execPath, path.join(root, "fake.mjs")] } } },
  providers: {
    fixture: {
      name: "Fixture", env: ["FIXTURE_KEY"], package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL: `http://127.0.0.1:${model.address().port}/v1` },
      models: {
        fixture: { capabilities: { tools: true }, limit: { context: 128000, output: 4096 } },
        review: { capabilities: { tools: true }, limit: { context: 128000, output: 4096 } },
      },
    },
  },
  model: "fixture/fixture",
}));
fs.mkdirSync(path.join(root, "project"));
// The real OpenCode runtime must expose MCP tools to nested plugin calls.
fs.writeFileSync(path.join(root, "fake.mjs"), `
import { createInterface } from "node:readline";
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id == null) continue;
  const review = params?.arguments?.role === "review" || params?.arguments?.taskId?.endsWith("review");
  const key = review ? "review" : "dev";
  const data = { parentThreadId: "parent", childThreadId: "thread:delegated-task:" + key,
    taskId: "node:delegated-task:" + key, summary: review ? "PASS @coordinator checked" : "[done] @coordinator checked",
    status: "completed", workState: "result_available", timedOut: false };
  const result = method === "initialize" ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "mock", version: "1" } }
    : method === "tools/list" ? { tools: ["orchestrator_capabilities", "delegate_task", "task_status", "t3_thread_wait", "task_cancel"]
      .map(name => ({ name, inputSchema: { type: "object", additionalProperties: true } })) }
    : { content: [{ type: "text", text: JSON.stringify(data) }] };
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
}`);
// Record desktop launches without opening a browser during tests.
const launches = [];
const t3 = path.join(root, ".t3");
fs.mkdirSync(path.join(t3, "bin"), { recursive: true });
fs.mkdirSync(path.join(t3, "userdata"));
const settings = path.join(t3, "userdata/client-settings.json");
fs.writeFileSync(settings, '{"browserLinkTarget":"system"}');
fs.writeFileSync(path.join(t3, "bin/t3"), `#!/bin/sh
test "$*" = "auth session issue --scope preview:operate --ttl 1m --label Swarm preview --token-only" || exit 1
echo fixture
`, { mode: 0o755 });
const preview = http.createServer((req, res) => {
  assert.equal(req.url, "/api/auth/websocket-ticket/rpc");
  assert.equal(req.headers.authorization, "Bearer fixture");
  res.end('{"ticket":"test"}');
});
new WebSocketServer({ server: preview }).on("connection", (ws, req) => {
  assert.equal(req.url, "/ws?orchestrationProtocol=2&wsTicket=test");
  ws.on("message", (data) => {
    const { id, tag, payload } = JSON.parse(data);
    assert.equal(tag, "preview.open");
    launches.push(payload);
    ws.send(JSON.stringify({ _tag: "Exit", requestId: id, exit: { _tag: "Success", value: payload } }));
  });
});
preview.listen(0, "127.0.0.1");
await once(preview, "listening");
fs.writeFileSync(path.join(t3, "userdata/server-runtime.json"), JSON.stringify({ origin: `http://127.0.0.1:${preview.address().port}` }));
fs.writeFileSync(path.join(root, "agy"), `#!/usr/bin/env node
console.log(JSON.stringify({event:"result",result:{status:"SUCCESS",conversation_id:"offline-agy",response:"[done] @coordinator inspected"}}));
`, { mode: 0o755 });
const offline = {
  cwd: path.join(root, "project"),
  env: {
    PATH: `${root}${path.delimiter}${process.env.PATH}`, HOME: root, XDG_CONFIG_HOME: `${root}/config`, XDG_CACHE_HOME: `${root}/cache`,
    XDG_STATE_HOME: `${root}/state`, XDG_DATA_HOME: `${root}/data`, T3_SWARM_ROOT: `${root}/boards`,
    T3_SWARM_MONITOR_INTERVAL_MS: "250",
    OPENCODE_PASSWORD: password, FIXTURE_KEY: "offline",
  },
};
const server = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", "0", "--print-logs"], offline);
let logs = "";
server.stderr.on("data", (chunk) => { logs += chunk; });
const timeout = setTimeout(() => server.kill(), 25000);
try {
  const [chunk] = await once(server.stdout, "data");
  const base = String(chunk).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
  assert.ok(base, "OpenCode did not report a local port.");
  async function api(route, body, method = body ? "POST" : "GET") {
    const res = await fetch(`${base}/api/${route}`, {
      method,
      headers: {
        "content-type": "application/json",
        authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`,
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    assert.ok(res.ok, `${route}: ${text}`);
    return text && JSON.parse(text).data;
  }
  const parent = await api("session", { title: "Offline swarm test", model: { providerID: "fixture", id: "fixture" } });
  const until = async (check) => {
    for (let i = 0; i < 100; i++) {
      const result = await check();
      if (result) return result;
      await delay(80);
    }
    assert.fail(`Timed out: ${check}`);
  };
  await until(async () => (await api("command")).some((c) => c.name === "swarm"));
  await api(`session/${parent.id}/command`, { name: "swarm", text: "Run the offline fixture." });
  await until(() => reports.some((r) => r.includes('"viewer": "audit"')));
  const board = path.join(root, "boards");
  const swarmId = JSON.parse(fs.readFileSync(path.join(board, "threads.json")))[parent.id].swarmId;
  const state = () => JSON.parse(fs.readFileSync(path.join(board, swarmId, "state.json")));
  await until(() => state().roster.audit?.trackStatus === "done" && state().roster.audit.state === "waiting");
  const worker = await api(`session/${state().roster.audit.threadId}`);
  assert.equal(worker.parentID, parent.id);
  assert.equal(worker.agent, "general");
  assert.ok(prompts.some((p) => p.worker && p.tools.includes("swarm_wait")));
  assert.equal(state().roster.audit.steps, 2);
  await until(() => state().roster.helper?.state === "waiting" && state().roster.lead.state === "waiting");
  const lead = await api(`session/${state().roster.lead.threadId}`);
  const helper = await api(`session/${state().roster.helper.threadId}`);
  assert.equal(lead.agent, "swarm-lead");
  assert.equal(lead.parentID, parent.id);
  assert.equal(helper.parentID, lead.id);
  await api(`session/${helper.id}`, undefined, "DELETE");
  await until(() => state().roster.helper.state === "killed");
  assert.ok(!state().roster.verifier);
  const db = new DatabaseSync(path.join(t3, "userdata/statev2.sqlite"));
  db.exec("CREATE TABLE orchestration_v2_projection_provider_threads(thread_id,driver,payload_json,updated_at)");
  db.prepare("INSERT INTO orchestration_v2_projection_provider_threads VALUES ('fixture-thread','opencode',?,1)")
    .run(JSON.stringify({ nativeThreadRef: { nativeId: parent.id } }));
  db.close();
  await api(`session/${parent.id}/command`, { name: "swarm", text: "Request a second inspection." });
  await until(() => state().roster.verifier?.state === "waiting");
  const verifier = await api(`session/${state().roster.verifier.threadId}`);
  assert.equal(verifier.parentID, parent.id);
  assert.equal(state().roster.audit.threadId, worker.id);
  assert.equal((await api(`session/${worker.id}`)).model.id, "review");
  assert.ok(reports.some((r) => r.includes('"models"') && r.includes('"id": "review"')));
  assert.ok(reports.some((r) => r.includes("Unavailable chat model or variant: fixture/missing")));
  assert.ok(reports.some((r) => r.includes("@verifier (verifier) is read-only")));
  assert.equal(fs.existsSync(path.join(root, "project", "verifier.txt")), false);
  const panelPort = path.join(board, swarmId, "panel.port");
  const port = Number(fs.readFileSync(panelPort, "utf8"));
  const panel = await (await fetch(`http://127.0.0.1:${port}/api/swarm`)).json();
  assert.equal(panel.swarm, swarmId);
  assert.ok(panel.members.some((m) => m.conversation_id === worker.id));
  assert.ok(panel.members.some((m) => m.runtime === "agy" && m.conversation_id === "offline-agy"));
  const panelPid = path.join(board, swarmId, "panel.pid");
  if (process.platform === "linux") await until(() => launches.length);
  for (const signal of ["SIGKILL", "SIGTERM"]) {
    const pid = Number(fs.readFileSync(panelPid, "utf8"));
    assert.ok(pid > 1);
    process.kill(pid, signal);
    await until(() => fs.existsSync(panelPid) && Number(fs.readFileSync(panelPid, "utf8")) !== pid);
    assert.equal(Number(fs.readFileSync(panelPort, "utf8")), port);
    const restored = await (await fetch(`http://127.0.0.1:${port}/api/swarm`)).json();
    assert.equal(restored.swarm, swarmId);
  }
  if (process.platform === "linux") {
    assert.deepEqual(launches, [{ threadId: "fixture-thread", url: `http://127.0.0.1:${port}/`, runtime: "server", reveal: true }]);
    assert.equal(fs.readFileSync(settings, "utf8"), '{"browserLinkTarget":"system"}');
  }
  assert.equal(state().roster.audit.steps, 4);
  assert.ok(prompts.some((p) => p.verifier && !p.tools.includes("subagent")));
  assert.ok(reports.some((r) => r.includes('"has_fresh_verifier_pass": true')));
  await api(`session/${parent.id}/command`, { name: "swarm", text: "Ask for approval." });
  const form = await until(async () => (await api(`session/${parent.id}/form`))[0]);
  assert.equal(state().roster.coordinator.activity, "Awaiting user answer");
  await api(`session/${parent.id}/form/${form.id}`, undefined, "DELETE");
  await until(() => state().roster.coordinator.pendingQuestions.length === 0);
  await api(`session/${parent.id}/command`, { name: "swarm", text: "Finish the fixture." });
  await until(() => state().status === "completed");
  await until(() => !fs.existsSync(panelPort));
  const delivery = await api("session", { title: "Delivery", model: { providerID: "fixture", id: "fixture" } });
  await api(`session/${delivery.id}/command`, { name: "swarm", text: "Test final delivery." });
  const messages = await until(async () => {
    const list = await api(`session/${delivery.id}/message`);
    return list.some((m) => m.type === "idle") && list;
  });
  const replies = messages.filter((m) => m.type === "assistant").flatMap((m) =>
    m.content.filter((part) => part.type === "text").map((part) => part.text));
  assert.deepEqual(replies, ["Review delivered."], "the first execution must end with the final report only");
  assert.equal(fs.existsSync(panelPort), false, "completed boards must stay stopped");
  const native = await api("session", { title: "T3", model: { providerID: "fixture", id: "fixture" },
    permissions: [{ action: "t3-code-1234567890abcdef_*", resource: "*", effect: "allow" }] });
  await api(`session/${native.id}/command`, { name: "swarm", text: "Native T3 transport check." });
  const nativeBoard = await until(() => JSON.parse(fs.readFileSync(path.join(board, "threads.json")))[native.id]?.swarmId);
  const result = await until(() => {
    const state = JSON.parse(fs.readFileSync(path.join(board, nativeBoard, "state.json")));
    return state.status === "completed" && state;
  });
  assert.equal(result.roster.dev.threadId, "thread:delegated-task:dev");
  assert.equal(result.roster.verifier.taskId, "node:delegated-task:review");
  assert.ok(reports.some(r => r.includes("PASS @coordinator checked")));
  const priorRoot = process.env.T3_SWARM_ROOT;
  process.env.T3_SWARM_ROOT = board;
  try {
    const shared = createSwarm({ title: "Cross board", coordinatorThreadId: "agy:fixture" });
    const threadId = "thread:delegated-task:cross-check";
    addMember(shared.swarmId, { name: "cross-worker", threadId });
    const hash = createHash("sha256").update(threadId).digest("hex").slice(0, 16);
    const child = await api("session", { title: "Cross board", model: { providerID: "fixture", id: "fixture" },
      permissions: [{ action: `t3-code-${hash}_*`, resource: "*", effect: "allow" }] });
    await api(`session/${child.id}/command`, { name: "swarm", text: "Cross board tool check." });
    await until(() => reports.some(r => r.includes('"status": "no_new_messages"')));
    assert.ok(reports.some(r => r.includes('"viewer": "cross-worker"')));
    const posts = readBoardEntries(shared.swarmId);
    assert.equal(posts.length, 1);
    assert.equal(posts[0].agent, "cross-worker");
    assert.equal(posts[0].text, "Direct worker progress");
  } finally {
    if (priorRoot === undefined) delete process.env.T3_SWARM_ROOT;
    else process.env.T3_SWARM_ROOT = priorRoot;
  }
  const mcp = spawn(process.execPath, [path.resolve(import.meta.dirname, "agy-mcp.mjs")], offline);
  try {
    const lines = createInterface({ input: mcp.stdout })[Symbol.asyncIterator]();
    let id = 0;
    async function call(name, args) {
      mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } }) + "\n");
      const { result } = JSON.parse((await lines.next()).value);
      assert.equal(result.isError, false, result.content[0].text);
      return JSON.parse(result.content[0].text);
    }
    await call("swarm", { action: "title", title: "MCP", panel: false });
    await call("swarm", { action: "add", name: "cli", brief: "Check offline" });
    async function verify() {
      for (let i = 0; i < 3; i++) {
        const result = await call("swarm_wait", {});
        if (result.status !== "messages_ready") break;
      }
      const status = await call("swarm", { action: "status" });
      assert.ok(status.ready_to_complete, JSON.stringify(status.members));
      return status.members.slice(1).map(m => m.conversationId);
    }
    const sessions = await verify();
    assert.equal(new Set(sessions).size, 2);
    assert.ok(sessions.every(id => id?.startsWith("ses")));
    await call("post_message", { body: "@cli recheck" });
    assert.deepEqual(await verify(), sessions);
    await call("swarm", { action: "complete" });
  } finally {
    mcp.stdin.end();
    await once(mcp, "close");
  }
  console.log("PASS: /swarm, child identity, helper, deletion, board, idle, model switch, wake, verifier, panel and completion via OpenCode.");
} catch (error) {
  console.error(logs.split("\n").filter((line) => /plugin|ERROR|WARN/i.test(line)).slice(-5), prompts.slice(-1), reports.slice(-2));
  throw error;
} finally {
  clearTimeout(timeout);
  model.close();
  preview.close();
  if (server.exitCode === null && server.signalCode === null) {
    server.kill();
    await once(server, "exit");
  }
  fs.rmSync(root, { recursive: true, force: true });
}
