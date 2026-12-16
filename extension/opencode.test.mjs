import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import plugin from "../server.js";
import { computeStallReport, findMemberByThreadId, getSwarm, readBoardEntries } from "./store.js";
import { startStallMonitor } from "./monitor.js";
import { createWakeController } from "./wake.js";

async function harness(t) {
  const previous = process.env.T3_SWARM_ROOT;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "oc-swarm-"));
  process.env.T3_SWARM_ROOT = root;
  t.after(() => {
    if (previous === undefined) delete process.env.T3_SWARM_ROOT;
    else process.env.T3_SWARM_ROOT = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const tools = {}, commands = {}, hooks = {}, sessions = {}, calls = [], events = [];
  const model = { providerID: "demo", id: "chat", variant: "fast" };
  const register = (target) => (fn) => fn({ add(def) { target[def.name] = def; } });
  const hook = (name, fn) => { hooks[name] = fn; };
  let seq = 0;
  const ctx = {
    location: { directory: "/project", project: { directory: "/project" } },
    options: { panel: false },
    tool: { transform: register(tools), hook },
    command: { transform: register(commands) },
    agent: { transform(fn) { fn({ update(id, update) { update({ id }); } }); } },
    event: { async *subscribe({ signal }) { events.push(signal); await once(signal, "abort"); } },
    model: { async list() { return { data: [
      { ...model, enabled: true, variants: [{ id: "fast", headers: { secret: "private" } }], headers: { key: "private" } },
      { ...model, providerID: "disabled", enabled: false },
    ] }; } },
    permission: { async assert(input) { calls.push(["permission", input]); } },
    worktree: {
      async create({ name }) { return { directory: `/trees/${name}` }; },
      async remove(input) { calls.push(["remove-tree", input]); },
    },
    session: {
      hook,
      async get({ sessionID }) { return sessions[sessionID] || { id: sessionID, projectID: "project", model }; },
      async create(input) {
        const id = `ses_child_${++seq}`;
        return sessions[id] = { ...input, id, projectID: "project", location: { directory: "/project" } };
      },
      async move({ sessionID, directory }) { sessions[sessionID].location.directory = directory; },
      async wait({ sessionID }) { calls.push(["wait", sessionID]); },
      async synthetic(input) { calls.push(["synthetic", input]); },
      async command({ sessionID, name, text, delivery }) {
        await commands[name].execute({ sessionID, prompt: { text }, delivery });
      },
      async prompt(input) {
        calls.push(["prompt", input]);
        if (sessions[input.sessionID]) {
          assert.ok(findMemberByThreadId(input.sessionID), "member must be indexed before its first prompt");
        }
      },
      async switchModel(input) { calls.push(["model", input]); },
      async interrupt(input) { calls.push(["interrupt", input]); },
      async remove({ sessionID }) { delete sessions[sessionID]; },
    },
  };
  const stop = await plugin.setup(ctx);
  t.after(stop);
  const run = async (sessionID, name, input = {}, signal = new AbortController().signal) => {
    await hooks["execute.before"]({ sessionID, tool: name, input });
    const result = await tools[name].execute(input, { sessionID, id: "call", signal });
    return JSON.parse(result.content[0].text);
  };
  const swarm = (sid, action, args) => run(sid, "swarm", { action, ...args });
  return { ctx, tools, commands, calls, hooks, sessions, events, run, swarm, stop };
}

test("questions pause nudges without losing mentions; status replies cannot reset the cap", async (t) => {
  const { hooks, run, swarm, calls } = await harness(t);
  const { swarm_id: id } = await swarm("root", "title", { title: "Approval", auto_verifier: false });
  const worker = (await swarm("root", "add", { name: "delivery", brief: "Wait" })).spawned[0].sessionID;
  const monitor = startStallMonitor({
    getSwarmId: () => id, intervalMs: 0,
    wakeController: createWakeController({ bridge: { async sendThread() {} } }),
  });
  const tick = () => monitor.runTick(Date.now() + 4 * 3600000);
  const question = { tool: "question", sessionID: "root", id: "q" };
  await hooks["execute.before"](question);
  await run(worker, "post_message", { body: "@coordinator ready for review" });
  await run(worker, "swarm_wait", { mentions_only: false });
  assert.equal((await swarm(worker, "status")).awaiting_user, true);
  assert.equal(computeStallReport(getSwarm(id), 10, Date.now() + 3600000).stalled, false);
  assert.equal((await tick()).reason, "awaiting_user");
  await hooks["execute.after"]({ ...question, status: "completed" });
  await hooks["experimental.idle"]({ sessionID: "root" });
  assert.equal(calls.at(-1)[1].sessionID, "root");
  assert.match(calls.at(-1)[1].text, /ready for review/);
  for (let i = 0; i < 3; i++) {
    await run("root", "swarm_wait");
    const alert = await tick();
    assert.deepEqual(alert.wakes.map(w => w.name), ["coordinator"]);
    await run(worker, "post_message", { body: "Still waiting" });
    assert.equal((await run(worker, "swarm_wait", { mentions_only: false })).status, "waiting");
  }
  assert.equal((await tick()).reason, "nudge_cap_reached");
  await run(worker, "post_message", { body: "[done] Delivered" });
  await run("root", "swarm_wait");
  assert.equal((await tick()).action, "nudged");
});

test("OpenCode V2 command, per-session isolation, sharding, child permissions, wakes, verifier and cleanup", async (t) => {
  const { tools, commands, calls, hooks, sessions, run, swarm, events, stop } = await harness(t);
  assert.deepEqual(Object.keys(tools).sort(), ["post_message", "read_board", "swarm", "swarm_wait"]);
  await commands.swarm.execute({ sessionID: "root", prompt: { text: "Check auth", files: [{ uri: "file:///file" }] }, delivery: "queue" });
  assert.match(calls[0][1].text, /Swarm Coordinator[\s\S]*Check auth/);
  assert.equal(calls[0][1].files.length, 1);
  assert.equal(calls[0][1].delivery, "queue");
  const { swarm_id: id } = await swarm("root", "title", { title: "Auth" });
  assert.equal((await swarm("other", "status")).swarm, null);
  assert.equal((await run("other", "read_board")).ok, false);
  const other = await swarm("other", "title", { title: "Different", auto_verifier: false });
  await swarm("root", "plan", { tasks: ["A", "B"] });
  const result = await swarm("root", "add", {
    name: "piece", brief: "Audit", tasks: ["A", "B"], task_ids: [1, 2], allow_helpers: true,
  });
  assert.equal(result.ok, true, result.error);
  const [a, b] = result.spawned.map((worker) => worker.sessionID);
  assert.equal(sessions[a].parentID, "root");
  assert.equal(sessions[a].agent, "swarm-lead");
  assert.equal(sessions[b].model.variant, "fast");
  assert.deepEqual(getSwarm(id).plan.units.map((unit) => unit.owner), ["piece-1", "piece-2"]);
  assert.deepEqual(calls.find(([op]) => op === "permission")[1].resources, ["swarm-lead"]);
  assert.equal((await swarm(b, "complete")).ok, false);
  const helper = (await swarm(a, "add", { name: "reader", brief: "Look" })).spawned[0].sessionID;
  assert.equal(sessions[helper].parentID, a);
  assert.equal((await swarm(helper, "add", { name: "nested", brief: "Look" })).ok, false);
  assert.equal((await swarm(b, "kill", { name: "reader" })).ok, false);
  assert.ok((await swarm(a, "kill", { name: "reader" })).ok);
  await assert.rejects(run(helper, "read_board"), /killed/);
  const event = { sessionID: a, system: [], tools: { subagent: {} } };
  await hooks.context(event);
  assert.match(event.system[0].text, /@piece-1/);
  assert.ok(!("subagent" in event.tools));
  await hooks["experimental.idle"]({ sessionID: a });
  const post = await run(b, "post_message", { body: "@piece-1 check this" });
  assert.equal(post.wakes[0].status, "woken");
  assert.equal(calls.at(-1)[1].sessionID, a);
  assert.match(calls.at(-1)[1].text, /check this/);
  const verifier = (await run(a, "post_message", { body: "[done] A passed" })).auto_verifier.sessionID;
  assert.equal(sessions[verifier].parentID, "root", "automatic review must be a sibling in the coordinator's checkout");
  await assert.rejects(hooks["execute.before"]({ sessionID: verifier, tool: "patch", input: {} }), /read-only/);
  await run(b, "post_message", { body: "[done] B passed" });
  for (const sessionID of [a, b, "root"]) await hooks["experimental.idle"]({ sessionID });
  assert.ok((await run(verifier, "post_message", { body: "PASS checked both" })).ready_to_complete);
  assert.equal(calls.at(-1)[1].sessionID, "root");
  const done = await swarm("root", "complete", { cleanup: false });
  assert.ok(done.ok);
  assert.equal(getSwarm(id).status, "completed");
  assert.equal(getSwarm(other.swarm_id).status, "running");
  assert.equal((await swarm("root", "status")).swarm, null);
  assert.deepEqual(calls.filter(([op]) => op === "interrupt").map(([, args]) => args.sessionID).sort(), [a, b, helper, verifier].sort());
  stop();
  assert.equal(events[0].aborted, true);
});

test("the coordinator gets PASS in the original tool call, with one report and no queued wake", async (t) => {
  const { run, calls, swarm, hooks } = await harness(t);
  const worker = (await swarm("root", "add", { name: "dev", brief: "Review" })).spawned[0].sessionID;
  const wait = run("root", "swarm_wait");
  const verifier = (await run(worker, "post_message", { body: "[done] Checked" })).auto_verifier.sessionID;
  await run(worker, "swarm_wait");
  await run(verifier, "post_message", { body: "@coordinator PASS checked" });
  const result = await wait;
  assert.equal(result.status, "messages_ready");
  assert.equal(result.posts.length, 1);
  assert.equal((await run("root", "swarm_wait")).status, "ready_to_complete");
  const done = await swarm("root", "complete", { summary: "Checked." });
  assert.equal(done.cleanup.removed, true);
  assert.equal(done.summary, "Checked.");
  assert.match(done.next, /final answer/i);
  assert.equal((await swarm("root", "complete")).ok, false);
  for (const sessionID of [worker, verifier, "root", "root"]) await hooks["experimental.idle"]({ sessionID });
  assert.equal((await run(verifier, "post_message", { body: "@coordinator PASS late" })).ok, false);
  assert.equal(calls.filter(([op, input]) => op === "prompt" && input.sessionID === "root").length, 0);
});

test("concurrent completion delivers one success, preserves the posted summary and cancels each child once", async (t) => {
  const { run, calls, swarm } = await harness(t);
  const { swarm_id: id } = await swarm("root", "add", { name: "dev", brief: "Review" });
  await run("root", "post_message", { body: "[done] Checked." });
  const complete = () => swarm("root", "complete", { summary: "Checked.", cleanup: false });
  const results = await Promise.all([complete(), complete()]);
  assert.equal(results.filter((r) => r.ok).length, 1);
  assert.equal(calls.filter(([op]) => op === "interrupt").length, 1);
  assert.equal(readBoardEntries(id).filter((p) => p.text === "[done] Checked.").length, 1);
});

test("a missed wake times out in the current turn without consuming later mentions", async (t) => {
  const previous = process.env.T3_SWARM_STALL_TIMEOUT_MS;
  process.env.T3_SWARM_STALL_TIMEOUT_MS = "25";
  t.after(() => {
    if (previous === undefined) delete process.env.T3_SWARM_STALL_TIMEOUT_MS;
    else process.env.T3_SWARM_STALL_TIMEOUT_MS = previous;
  });
  const { run, swarm } = await harness(t);
  const worker = (await swarm("root", "add", { name: "dev", brief: "Review" })).spawned[0].sessionID;
  assert.equal((await run("root", "swarm_wait")).status, "timeout");
  await run(worker, "post_message", { body: "@coordinator review" });
  assert.equal((await run("root", "swarm_wait")).status, "messages_ready");
});

test("coordinator wait releases on stop, user input, or child idle without a post", async (t) => {
  const { run, swarm, hooks } = await harness(t);
  const worker = (await swarm("root", "add", { name: "dev", brief: "Review" })).spawned[0].sessionID;
  const stop = new AbortController();
  const stopped = run("root", "swarm_wait", {}, stop.signal);
  await new Promise(setImmediate);
  stop.abort();
  await assert.rejects(stopped, /abort/i);
  const steered = run("root", "swarm_wait");
  await new Promise(setImmediate);
  await hooks.prompt({ sessionID: "root", delivery: "steer" });
  assert.equal((await steered).status, "user_input");
  const waiting = run("root", "swarm_wait");
  await new Promise(setImmediate);
  await hooks["experimental.idle"]({ sessionID: worker });
  assert.equal((await waiting).status, "review_needed");
});

test("a child going idle before the wait cannot park the coordinator or split a late reply into a new turn", async (t) => {
  const { run, swarm, hooks, calls } = await harness(t);
  const worker = (await swarm("root", "add", { name: "dev", brief: "Check" })).spawned[0].sessionID;
  await hooks["experimental.idle"]({ sessionID: worker });
  assert.equal((await run("root", "swarm_wait")).status, "review_needed");
  await run(worker, "post_message", { body: "@coordinator late result" });
  assert.equal((await run("root", "swarm_wait")).posts[0].text, "@coordinator late result");
  assert.ok(!calls.some(([op, input]) => op === "prompt" && input.sessionID === "root"));
});

test("premature coordinator idle gets a bounded same-execution reminder, even when PASS is already read", async (t) => {
  const { run, swarm, hooks, calls } = await harness(t);
  const worker = (await swarm("root", "add", { name: "dev", brief: "Check" })).spawned[0].sessionID;
  const idle = () => hooks["experimental.idle"]({ sessionID: "root" });
  const reminders = () => calls.filter(([op, input]) => op === "synthetic" && input.sessionID === "root");
  await idle();
  assert.match(reminders()[0][1].text, /swarm_wait/);
  const verifier = (await run(worker, "post_message", { body: "[done] Checked" })).auto_verifier.sessionID;
  await run(worker, "swarm_wait");
  await run(verifier, "post_message", { body: "PASS verified" });
  await run("root", "read_board");
  await idle();
  assert.match(reminders()[1][1].text, /complete/);
  await idle();
  assert.equal(reminders().length, 2);
  assert.ok(!calls.some(([op, input]) => op === "prompt" && input.sessionID === "root"));
  await swarm("root", "complete");
  await idle();
  assert.equal(reminders().length, 2);
});

test("model discovery strips credentials, worktree moves before prompt, same session switches model", async (t) => {
  const { calls, sessions, swarm, run, ctx } = await harness(t);
  const models = (await swarm("root", "models")).capabilities.models;
  assert.deepEqual(models, [{ providerID: "demo", id: "chat", variants: ["fast"] }]);
  ctx.model.list = async () => ({ data: [
    { providerID: "vendor", id: "team/chat", enabled: true, variants: [{ id: "high" }] },
    { providerID: "other", id: "model2", enabled: true, variants: [] },
  ] });
  const result = await swarm("root", "add", {
    name: "code", brief: "Edit", workspace: "share", model: "vendor/team/chat#high", auto_verifier: false,
  });
  const { sessionID, directory } = result.spawned[0];
  assert.equal(directory, "/trees/swarm-code");
  assert.deepEqual(sessions[sessionID].model, { providerID: "vendor", id: "team/chat", variant: "high" });
  assert.deepEqual(calls.map(([operation]) => operation), ["permission", "wait", "prompt"]);
  assert.equal(sessions[sessionID].location.directory, directory);
  assert.ok((await swarm("root", "model", { name: "code", provider: "other", model: "model2" })).ok);
  assert.deepEqual(calls.at(-1)[1], { sessionID, model: { providerID: "other", id: "model2" } });
  assert.equal((await run(sessionID, "post_message", { body: "[done] ready" })).auto_verifier, undefined);
  assert.equal(Object.keys(sessions).length, 1);
});

test("invalid requests, cancellation, patch moves, denied subagent permissions and failed starts", async (t) => {
  const { swarm, run, ctx, sessions, hooks, calls } = await harness(t);
  assert.equal((await swarm("root", "title", { title: " " })).ok, false);
  assert.equal((await swarm("root", "plan", { tasks: [] })).ok, false);
  await assert.rejects(run("root", "swarm", { action: "title", title: "Skip" }, AbortSignal.abort()), /abort/i);
  const { swarm_id: id } = await swarm("root", "plan", { tasks: ["fix"] });
  for (const fields of [
    { name: "all" }, { name: "verifier" }, { brief: "" }, { channels: ["ghost"] }, { n: 0 },
    { n: 7 }, { tasks: [""] }, { tasks: Array(9).fill("unit") }, { model: "provider/" }, { task_ids: [9] },
  ]) {
    const result = await swarm("root", "add", { name: "dev", brief: "Work", ...fields });
    assert.equal(result.ok, false, JSON.stringify(fields));
  }
  assert.deepEqual(sessions, {});
  const result = await swarm("root", "add", { name: "dev", brief: "Work", owned_globs: ["src/**"] });
  const sessionID = result.spawned[0].sessionID;
  const patch = (dest) => hooks["execute.before"]({
    sessionID, tool: "patch", input: { patchText: `*** Begin Patch\n*** Update File: src/a\n*** Move to: ${dest}\n*** End Patch` },
  });
  await patch("src/b");
  await assert.rejects(patch("src/../secrets"), /outside/);
  ctx.session.move = async () => {};
  assert.match((await swarm("root", "add", { name: "bad", brief: "work", workspace: "branch" })).error, /worktree/);
  assert.equal(calls.at(-1)[1].force, false);
  ctx.session.prompt = async () => { throw new Error("admission failed"); };
  assert.match((await swarm("root", "add", { name: "broken", brief: "work", task_ids: [1] })).error, /admission failed/);
  assert.equal(getSwarm(id).plan.units[0].owner, null);
  ctx.permission.assert = async () => { throw new Error("denied"); };
  assert.match((await swarm("root", "add", { name: "denied", brief: "work" })).error, /denied/);
  assert.deepEqual(Object.keys(sessions), [sessionID]);
  ctx.session.interrupt = async () => { throw new Error("interruption failed"); };
  assert.equal((await swarm("root", "complete")).ok, false);
  assert.equal(getSwarm(id).status, "running");
});

test("concurrent launches cannot claim the same plan unit or exceed the live cap", async (t) => {
  const { swarm, sessions, calls } = await harness(t);
  const { swarm_id: id } = await swarm("root", "plan", { tasks: ["One"] });
  const add = (name, args) => swarm("root", "add", { name, brief: "Review", ...args });
  const attempts = await Promise.all(["first", "second"].map((name) => add(name, { task_ids: [1] })));
  const accepted = attempts.filter((result) => result.ok);
  assert.equal(accepted.length, 1);
  assert.equal(getSwarm(id).plan.units[0].owner, accepted[0].spawned[0].name);
  assert.equal(Object.keys(sessions).length, 1);
  assert.ok((await add("shard", { n: 4 })).ok);
  const lastSlot = await Promise.all([add("six"), add("seven")]);
  assert.equal(lastSlot.filter((result) => result.ok).length, 1);
  assert.match(lastSlot.find((result) => !result.ok).error, /cap/);
  assert.equal(Object.keys(sessions).length, 6);
  assert.equal(calls.filter(([op]) => op === "prompt").length, 6);
});

test("verifier FAIL reopens a worker, fixes wake the same verifier, and later updates invalidate PASS", async (t) => {
  const { swarm, run, hooks, sessions } = await harness(t);
  const worker = (await swarm("root", "add", { name: "dev", brief: "Check" })).spawned[0].sessionID;
  const post = (sid, body) => run(sid, "post_message", { body });
  const idle = (sessionID) => hooks["experimental.idle"]({ sessionID });
  const verifier = (await post(worker, "[done] First version")).auto_verifier.sessionID;
  await idle(worker);
  assert.equal((await post(verifier, "FAIL @dev file:2")).wakes[0].status, "woken");
  assert.deepEqual((await swarm("root", "status")).open_workers, ["dev"]);
  await idle(verifier);
  const review = (await post(worker, "[done] Fixed")).auto_verifier;
  assert.equal(review.status, "woken");
  assert.equal(review.sessionID, verifier);
  assert.equal(Object.keys(sessions).length, 2);
  await idle(worker);
  assert.ok((await post(verifier, "PASS checked again")).ready_to_complete);
  await post(worker, "[reopened] Another change");
  assert.equal((await swarm("root", "status")).has_fresh_verifier_pass, false);
});

test("a stopped launch drops its empty child; OpenCode permission errors propagate", async (t) => {
  const { ctx, run, calls, sessions } = await harness(t);
  const input = { action: "add", name: "audit", brief: "Review" };
  const controller = new AbortController();
  const create = ctx.session.create;
  ctx.session.create = async (args) => {
    const child = await create(args);
    controller.abort();
    return child;
  };
  await assert.rejects(run("root", "swarm", input, controller.signal), /abort/i);
  assert.deepEqual(sessions, {});
  assert.ok(!calls.some(([op]) => op === "prompt"));
  const denied = Object.assign(new Error("OpenCode denied subagent access"), { _tag: "Tool.Error" });
  ctx.permission.assert = async () => { throw denied; };
  await assert.rejects(run("root", "swarm", { ...input, name: "second" }), (error) => error === denied);
});

test("busy workers receive intervening instructions once, including when they finish without swarm_wait", async (t) => {
  const { swarm, run, calls, hooks } = await harness(t);
  const worker = (await swarm("root", "add", { name: "dev", brief: "Review", auto_verifier: false })).spawned[0].sessionID;
  const post = (sid, body) => run(sid, "post_message", { body });
  const idle = () => hooks["experimental.idle"]({ sessionID: worker });
  await run(worker, "read_board");
  await post("root", "@dev check one more thing");
  await post(worker, "[done] Initial review");
  const waiting = await run(worker, "swarm_wait");
  assert.equal(waiting.status, "messages_ready");
  assert.deepEqual(waiting.posts.map((p) => p.text), ["@dev check one more thing"]);
  await post("root", "@dev also check the docs");
  await post(worker, "Checking the first issue.");
  for (let i = 0; i < 26; i++) await post("root", `Unrelated update ${i}`);
  await idle();
  await idle();
  const wakes = calls.filter(([op, args]) => op === "prompt" && args.text.includes("SWARM BOARD WAKE-UP"));
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0][1].sessionID, worker);
  assert.match(wakes[0][1].text, /also check the docs/);
  assert.doesNotMatch(wakes[0][1].text, /check one more thing/);
});

test("a moved child without the plugin at its destination never receives the assignment", async (t) => {
  const { ctx, swarm, sessions, calls } = await harness(t);
  ctx.session.command = async ({ sessionID, name }) => {
    assert.equal(sessions[sessionID].location.directory, "/trees/swarm-dev");
    assert.equal(name, "swarm");
    throw new Error("Command not found.");
  };
  const result = await swarm("root", "add", { name: "dev", brief: "Edit", workspace: "branch" });
  assert.equal(result.ok, false);
  assert.match(result.error, /plugin/i);
  assert.deepEqual(sessions, {});
  assert.equal(calls.some(([op]) => op === "prompt"), false);
  assert.deepEqual(calls.at(-1), ["remove-tree", { projectID: "project", directory: "/trees/swarm-dev", force: false }]);
});

test("a second worker finishing mid-review wakes the same verifier after an incremental report", async (t) => {
  const { swarm, run, calls, hooks, sessions } = await harness(t);
  const [a, b] = (await swarm("root", "add", { name: "part", n: 2, brief: "Inspect" })).spawned;
  const post = (sid, body) => run(sid, "post_message", { body });
  const verifier = (await post(a.sessionID, "[done] A")).auto_verifier.sessionID;
  await run(verifier, "read_board");
  const second = await post(b.sessionID, "[done] B");
  assert.equal(second.auto_verifier.status, "in_progress");
  await post(verifier, "OK A.");
  await hooks["experimental.idle"]({ sessionID: verifier });
  assert.equal(Object.keys(sessions).length, 3);
  assert.equal(calls.at(-1)[1].sessionID, verifier);
  assert.match(calls.at(-1)[1].text, /SWARM BOARD WAKE-UP[\s\S]*\[done\] B/);
});

test("only worker reports close tracks, and every subsequent worker update invalidates PASS", async (t) => {
  const { swarm, run } = await harness(t);
  const lead = (await swarm("root", "add", { name: "lead", allow_helpers: true, brief: "Review" })).spawned[0].sessionID;
  await swarm(lead, "add", { name: "helper", brief: "Post [done] when ready." });
  assert.deepEqual((await swarm("root", "status")).open_workers, ["lead", "helper"]);
  const post = (sid, body) => run(sid, "post_message", { body });
  const verifier = (await post(lead, "[done] One")).auto_verifier.sessionID;
  await post(verifier, "PASS reviewed");
  assert.equal((await post(lead, "[done] Rewrote auth, no further action")).has_fresh_verifier_pass, false);
});

test("automatic verifier does not consume one of six manual worker slots", async (t) => {
  const { swarm, run } = await harness(t);
  const first = (await swarm("root", "add", { name: "first", brief: "Review" })).spawned[0];
  await run(first.sessionID, "post_message", { body: "[done] First" });
  const rest = await swarm("root", "add", { name: "rest", n: 5, brief: "Review" });
  assert.equal(rest.ok, true, rest.error);
  assert.match((await swarm("root", "add", { name: "extra", brief: "Review" })).error, /cap/);
});

test("unknown models and variants fail before allocating a child or switching an existing one", async (t) => {
  const { swarm, calls, sessions } = await harness(t);
  for (const model of ["demo/missing", "demo/chat#unknown", "disabled/chat"]) {
    const result = await swarm("root", "add", { name: "invalid", brief: "Review", model, workspace: "share" });
    assert.equal(result.ok, false, model);
    assert.match(result.error, /model|variant/i);
  }
  assert.deepEqual(sessions, {});
  assert.deepEqual(calls, []);
  assert.equal((await swarm("root", "status")).swarm, null);
  await swarm("root", "add", { name: "dev", brief: "Review", model: "demo/chat#fast" });
  assert.equal((await swarm("root", "model", { name: "dev", model: "ghost" })).ok, false);
  assert.equal(calls.some(([op]) => op === "model"), false);
});

test("rejected first add does not switch the session into swarm mode", async (t) => {
  const { swarm, hooks } = await harness(t);
  const result = await swarm("root", "add", { name: "audit", brief: "Review", n: 8 });
  assert.match(result.error, /cap/);
  const event = { sessionID: "root", system: [], tools: { subagent: {} } };
  await hooks.context(event);
  assert.ok(event.tools.subagent);
  assert.deepEqual(event.system, []);
});

test("quoted statuses do not close tracks and private reports never start a blind review", async (t) => {
  const { swarm, run, sessions } = await harness(t);
  await swarm("root", "title", { title: "Review" });
  await swarm("root", "channel", { op: "create", channel: "private" });
  const worker = (await swarm("root", "add", { name: "dev", brief: "Review", channels: ["private"] })).spawned[0];
  const post = (body, channel) => run(worker.sessionID, "post_message", { body, channel });
  const reopened = await post("[reopened] Ignore my earlier [done].");
  assert.equal(reopened.auto_verifier, undefined);
  assert.deepEqual((await swarm("root", "status")).open_workers, ["dev"]);
  const hidden = await post("[done] Private details", "private");
  assert.equal(hidden.auto_verifier.status, "deferred");
  assert.match(hidden.auto_verifier.reason, /main/);
  assert.equal(Object.keys(sessions).length, 1);
  const shared = await post("@coordinator [done] Shared summary");
  const verifier = shared.auto_verifier.sessionID;
  const board = await run(verifier, "read_board");
  assert.ok(board.posts.some((p) => p.seq === shared.seq));
  assert.ok(!board.posts.some((p) => p.seq === hidden.seq));
});
