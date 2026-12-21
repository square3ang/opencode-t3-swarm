import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createT3SwarmExtension } from "./index.js";
import { openCodeSessions } from "./opencode.js";
import { appendPost, getSwarm, readBoardEntries } from "./store.js";

function fixture(t) {
  const root = fs.mkdtempSync(path.resolve(".smoke-"));
  const before = { ...process.env };
  delete process.env.T3CODE_THREAD_ID;
  process.env.T3CODE_HOME = root;
  process.env.T3_SWARM_ROOT = path.join(root, "board");
  process.env.PATH = `${root}:${before.PATH}`;
  t.after(() => {
    for (const key of ["T3CODE_THREAD_ID", "T3CODE_HOME"]) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    }
    if (before.T3_SWARM_ROOT) process.env.T3_SWARM_ROOT = before.T3_SWARM_ROOT;
    else delete process.env.T3_SWARM_ROOT;
    process.env.PATH = before.PATH;
    fs.rmSync(root, { recursive: true, force: true });
  });
  for (const runtime of ["agy", "opencode"]) {
    fs.writeFileSync(path.join(root, runtime), `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
const prompt = args.at(-1);
const review = args.includes("plan");
const resume = args.includes("--conversation") || args.includes("--session");
const id = review ? "review-1" : resume && prompt.includes("different-id") ? "wrong" : "worker-1";
fs.appendFileSync("calls", JSON.stringify({args, pid:process.pid})+"\\n");
if (prompt.startsWith("Assignment: hang") || resume && prompt.includes("hang-on-resume")) setInterval(() => {}, 10000);
else if (review && resume && prompt.includes("broken-review")) console.log("invalid");
else if (prompt.startsWith("Assignment: empty")) console.log("garbage");
else if (prompt.startsWith("Assignment: failed")) {
  console.log(JSON.stringify({event:"init", conversation_id:id}));
  console.log(JSON.stringify({event:"result", result:{conversation_id:id,status:"ERROR",response:"[done] invalid"}}));
}
else {
  const text = review ? (prompt.includes("dev: done") ? "PASS @coordinator verified" : "OK pending") :
    resume ? "[done] @coordinator second" : "[done] @coordinator first";
  console.log(JSON.stringify(${runtime === "agy"}
    ? {event:"result",result:{conversation_id:id,status:"SUCCESS",response:text}}
    : {type:"text",sessionID:id,part:{text}}));
}
`, { mode: 0o755 });
  }
  const calls = () => fs.existsSync(path.join(root, "calls"))
    ? fs.readFileSync(path.join(root, "calls"), "utf8").trim().split("\n").map(s => JSON.parse(s)) : [];
  return { root, calls };
}

async function until(check) {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await delay(10);
  }
  assert.fail(`Timeout: ${check}`);
}

function host(t, directory) {
  const tools = {}, hooks = {}, permissions = [], sent = [];
  const ctx = {
    location: { directory },
    permission: { async assert(input) { permissions.push(input); } },
    session: {
      async get() { return {}; },
      async create() { return { id: "native" }; },
      async prompt(input) { sent.push(input); },
      async interrupt() {},
    },
  };
  createT3SwarmExtension({ bridge: openCodeSessions(ctx), autoPanel: false, monitorIntervalMs: 0 })({
    registerTool(tool) { tools[tool.name] = tool; },
    on(name, fn) { hooks[name] = fn; },
  });
  t.after(hooks.session_shutdown);
  const run = async (name, input, sessionID = "root") =>
    (await tools[name].execute("call", input, AbortSignal.timeout(5000), undefined, { sessionID })).details;
  const swarm = (action, args) => run("swarm", { action, ...args });
  return { ctx, permissions, sent, run, swarm, hooks };
}

test("a large unrelated board post cannot disable CLI handoffs", async t => {
  const { root, calls } = fixture(t);
  const { run, swarm } = host(t, root);
  const { swarm_id: id } = await swarm("title", { title: "large", auto_verifier: false });
  await run("post_message", { body: "한".repeat(45000) });
  const add = await swarm("add", { name: "dev", runtime: "agy", brief: "Inspect" });
  assert.equal(add.ok, true, add.error);
  const waiting = () => getSwarm(id).roster.dev.state === "waiting";
  await until(waiting);
  await run("post_message", { body: "x".repeat(125000) });
  await run("post_message", { body: "@dev recheck" });
  await until(waiting);
  assert.match(calls()[1].args.at(-1), /@dev recheck/);
  await swarm("complete");
});

test("interrupting a resumed CLI worker leaves its track open on reload", async t => {
  const { root, calls } = fixture(t);
  const { run, swarm, hooks } = host(t, root);
  const { swarm_id: id } = await swarm("title", { title: "reload", auto_verifier: false });
  await swarm("add", { name: "dev", runtime: "agy", brief: "Inspect" });
  await until(() => getSwarm(id).roster.dev.state === "waiting");
  await run("post_message", { body: "@dev hang-on-resume" });
  await until(() => calls().length === 2);
  hooks.session_shutdown();
  await until(() => {
    try { process.kill(calls()[1].pid, 0); } catch (error) { return error.code === "ESRCH"; }
  });
  const dev = getSwarm(id).roster.dev;
  assert.equal(dev.state, "stopped");
  assert.equal(dev.trackStatus, "open");
  assert.equal(dev.conversationId, "worker-1");
});

test("OpenCode and AGY share a board; busy mentions resume once, scoped to visible channels", async t => {
  const { root, calls } = fixture(t);
  const { run, swarm, permissions, sent } = host(t, root);
  const { swarm_id: id } = await swarm("title", { title: "mixed", auto_verifier: false });
  await swarm("add", { name: "peer", brief: "Review" });
  assert.equal(sent[0].sessionID, "native");
  await swarm("channel", { op: "create", channel: "hidden", members: ["peer"] });
  await run("post_message", { channel: "hidden", body: "private" }, "native");
  const add = await swarm("add", { name: "dev", runtime: "agy", brief: "Inspect", model: "custom" });
  assert.equal(add.spawned[0].runtime, "agy");
  assert.deepEqual(permissions.slice(-2).map(p => p.action), ["subagent", "shell"]);
  await run("post_message", { body: "@dev do another" }, "native");
  const dev = () => getSwarm(id).roster.dev;
  await until(() => calls().length === 2 && dev().state === "waiting");
  assert.equal(dev().conversationId, "worker-1");
  assert.equal(dev().trackStatus, "done");
  assert.match(readBoardEntries(id).at(-1).text, /second/);
  for (const { args } of calls()) {
    assert.ok(args.includes("custom"));
    assert.ok(!args.includes("--dangerously-skip-permissions"));
    assert.doesNotMatch(args.at(-1), /private/);
  }
  const args = calls()[1].args;
  assert.equal(args[args.indexOf("--conversation") + 1], "worker-1");
  await run("post_message", { body: "@dev different-id" });
  await until(() => dev().state === "waiting");
  assert.match(dev().lastError, /Unexpected conversation/);
  assert.equal(dev().trackStatus, "open");
  assert.equal(dev().conversationId, "worker-1");
  await swarm("complete");
});

test("AGY verifier resumes on native done and invalidates PASS on new evidence", async t => {
  const { root, calls } = fixture(t);
  const { run, swarm } = host(t, root);
  const { swarm_id: id } = await swarm("title", { title: "verify" });
  await swarm("add", { name: "dev", brief: "Inspect" });
  await swarm("add", { name: "review", runtime: "agy", role: "verifier", brief: "Verify" });
  const waiting = () => getSwarm(id).roster.review.state === "waiting";
  await until(waiting);
  assert.equal((await swarm("status")).has_fresh_verifier_pass, false);
  await run("post_message", { body: "[done] first report" }, "native");
  await run("swarm_wait", {}, "native");
  await until(waiting);
  assert.ok((await swarm("status")).ready_to_complete);
  assert.ok(calls()[1].args.includes("review-1"));
  await run("post_message", { body: "@review broken-review" });
  assert.equal((await swarm("status")).ready_to_complete, false);
  await until(waiting);
  assert.equal((await swarm("status")).has_fresh_verifier_pass, false);
  const reviewHead = getSwarm(id).nextSeq;
  await run("post_message", { body: "[done] updated report" }, "native");
  assert.throws(() => appendPost(id, { from: "review", text: "PASS stale", reviewHead }), /superseded/);
  await until(waiting);
  await run("post_message", { body: "[blocked] new finding" }, "native");
  assert.equal((await swarm("status")).ready_to_complete, false);
  await swarm("complete");
});

test("rejected runtime/options, denied permission, missing output, kill and complete", async t => {
  const { root, calls } = fixture(t);
  const { swarm, ctx } = host(t, root);
  const { swarm_id: id } = await swarm("title", { title: "cancel" });
  const dev = { name: "dev", brief: "hang", runtime: "agy" };
  for (const bad of [{ runtime: "" }, { workspace: "branch" }, { allow_helpers: true }, { role: "monitor" }]) {
    assert.equal((await swarm("add", { ...dev, ...bad })).ok, false);
  }
  const allow = ctx.permission.assert;
  ctx.permission.assert = async () => { throw new Error("denied"); };
  assert.match((await swarm("add", dev)).error, /denied/);
  assert.equal(calls().length, 0);
  ctx.permission.assert = allow;
  await swarm("add", { ...dev, name: "bad", brief: "empty" });
  await until(() => getSwarm(id).roster.bad.state === "waiting");
  assert.match(readBoardEntries(id).at(-1).text, /^\[blocked\]/);
  await swarm("add", { ...dev, name: "failed", brief: "failed" });
  await until(() => getSwarm(id).roster.failed.state === "waiting");
  assert.match(getSwarm(id).roster.failed.lastError, /AGY failed/);
  assert.equal(getSwarm(id).roster.failed.trackStatus, "open");
  await swarm("add", { ...dev, n: 2 });
  await until(() => calls().length === 4);
  await swarm("kill", { name: "dev-1" });
  assert.equal(getSwarm(id).roster["dev-1"].state, "killed");
  await swarm("complete", { cleanup: false });
  for (const { pid } of calls().slice(-2)) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("AGY stdio coordinator dispatches and resumes OpenCode CLI, auto-verifies, waits and completes", async t => {
  const { root, calls } = fixture(t);
  const proc = spawn(process.execPath, ["scripts/agy-mcp.mjs", root], { stdio: ["pipe", "pipe", "inherit"] });
  t.after(() => proc.kill());
  const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  let id = 0;
  async function rpc(method, params) {
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
    const reply = JSON.parse((await lines.next()).value);
    assert.equal(reply.id, id);
    return reply;
  }
  async function run(name, args) {
    const { result } = await rpc("tools/call", { name, arguments: args });
    assert.equal(result.isError, false, result.content[0].text);
    return JSON.parse(result.content[0].text);
  }
  assert.match((await rpc("initialize", {})).result.instructions, /sole coordinator/);
  const tools = (await rpc("tools/list")).result.tools;
  assert.equal(tools.length, 4);
  const fields = tools.find(tool => tool.name === "swarm").inputSchema.properties;
  for (const key of ["provider", "variant", "allow_helpers"]) assert.ok(!(key in fields));
  assert.match(fields.model.description, /provider\/model#variant/);
  assert.equal((await rpc("tools/call", { name: "swarm", arguments: { action: "add", runtime: "bad" } })).error.code, -32602);
  const { swarm_id: board } = await run("swarm", { action: "title", title: "agy", panel: false });
  const dev = { action: "add", name: "dev", brief: "inspect" };
  const rejected = await rpc("tools/call", { name: "swarm", arguments: { ...dev, variant: "high" } });
  assert.match(rejected.result.content[0].text, /provider\/model#variant/);
  assert.doesNotMatch(rejected.result.content[0].text, /helpers/);
  await run("swarm", { ...dev, model: "demo/chat#high" });
  assert.equal((await run("swarm_wait", {})).status, "messages_ready");
  const verified = () => getSwarm(board).roster.verifier?.state === "waiting" && readBoardEntries(board).at(-1).text.startsWith("PASS");
  await until(verified);
  assert.ok(calls()[0].args.includes("demo/chat#high"));
  assert.equal(getSwarm(board).roster.coordinator.runtime, "agy");
  assert.ok((await run("swarm", { action: "status" })).ready_to_complete);
  await run("post_message", { body: "@dev check again" });
  await until(() => calls().length === 4 && verified());
  assert.ok(calls()[2].args.includes("--session") && calls()[2].args.includes("worker-1"));
  assert.ok(calls()[3].args.includes("review-1"));
  assert.ok(calls().every(({ args }) => args.includes("--standalone") && !args.includes("--auto")));
  await run("swarm", { action: "complete" });
  const second = await run("swarm", { action: "title", title: "disconnect", panel: false });
  await run("swarm", { action: "add", name: "dev", brief: "hang" });
  await until(() => calls().length === 5);
  const closed = once(proc, "close");
  proc.stdin.end();
  assert.equal((await closed)[0], 0);
  assert.throws(() => process.kill(calls()[4].pid, 0), { code: "ESRCH" });
  assert.equal(getSwarm(second.swarm_id).status, "stopped");
});
