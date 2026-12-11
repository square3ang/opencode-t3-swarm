import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { addMember, appendPost, createSwarm, getSwarm, manageChannel, readBoardEntries, readPosts, verifierVerdict } from "./store.js";
import { hasFreshVerifierPass, isVerifierAuthor } from "./monitor.js";
import { resolveWakeTargets } from "./wake.js";

function withTempRoot(fn) {
  const prev = process.env.T3_SWARM_ROOT;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-t3-swarm-policy-"));
  process.env.T3_SWARM_ROOT = root;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.T3_SWARM_ROOT;
    else process.env.T3_SWARM_ROOT = prev;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("verifier/monitor names are reserved for their role", () =>
  withTempRoot(() => {
    const { swarmId } = createSwarm({ id: "policy-names", title: "t" });
    assert.throws(() => addMember(swarmId, { name: "verifier-9", role: "worker" }), /reserved for role verifier/);
    assert.throws(() => addMember(swarmId, { name: "monitor", role: "worker" }), /reserved for role monitor/);
    assert.equal(addMember(swarmId, { name: "verifier-9", role: "verifier" }).name, "verifier-9");
  }));

test("only role=verifier members count as verifier PASS", () => {
  const worker = { name: "verifier", role: "worker" };
  assert.equal(isVerifierAuthor("verifier", worker), false);
  assert.equal(isVerifierAuthor("verifier", undefined), true); // legacy row
  assert.equal(isVerifierAuthor("qa", { name: "qa", role: "verifier" }), true);
  const entries = [{ agent: "verifier", text: "PASS all good" }];
  assert.equal(hasFreshVerifierPass(entries, { verifier: worker }), false);
  assert.equal(hasFreshVerifierPass(entries, { verifier: { name: "verifier", role: "verifier" } }), true);
});

test("@#channel mention stops matching after channel is archived", () =>
  withTempRoot(() => {
    const { swarmId } = createSwarm({ id: "policy-chan", title: "t" });
    addMember(swarmId, { name: "alice", role: "worker" });
    addMember(swarmId, { name: "bob", role: "worker" });
    manageChannel(swarmId, { op: "create", channel: "ui", members: ["bob"] });
    const { entry } = appendPost(swarmId, { from: "alice", text: "hey @#ui please look" });
    assert.deepEqual(entry.channel_mentions, ["ui"]);

    const before = readPosts(swarmId, { viewerName: "bob", mentionsOnly: true, advanceCursor: false });
    assert.ok(before.entries.some((e) => e.seq === entry.seq));
    assert.ok(resolveWakeTargets(getSwarm(swarmId), entry).some((m) => m.name === "bob"));

    manageChannel(swarmId, { op: "archive", channel: "ui" });
    const after = readPosts(swarmId, { viewerName: "bob", mentionsOnly: true, advanceCursor: false });
    assert.ok(!after.entries.some((e) => e.seq === entry.seq));
    const stored = readBoardEntries(swarmId).find((e) => e.seq === entry.seq);
    assert.ok(!resolveWakeTargets(getSwarm(swarmId), stored).some((m) => m.name === "bob"));
  }));

test("verifier verdict counts only as the leading uppercase word", () =>
  withTempRoot(() => {
    assert.equal(verifierVerdict("@coordinator PASS — all tracks verified"), "PASS");
    assert.equal(verifierVerdict("FAIL @auth src/a.ts:12"), "FAIL");
    assert.equal(verifierVerdict("@coordinator OK (incremental) ... final PASS pending"), null);
    assert.equal(verifierVerdict("@coordinator OK 11/11 pass, 0 fail"), null);

    const { swarmId } = createSwarm({ title: "Verdict" });
    addMember(swarmId, { name: "auth", role: "worker", threadId: "t_auth" });
    addMember(swarmId, { name: "verifier", role: "verifier", threadId: "t_ver" });
    appendPost(swarmId, { from: "auth", text: "[done] auth" });

    // Incremental note mentioning the worker with "0 fail" must not reopen its track or count as PASS.
    appendPost(swarmId, { from: "verifier", text: "@coordinator OK @auth checked: 11/11 pass, 0 fail. final PASS pending" });
    let state = getSwarm(swarmId);
    assert.equal(state.roster.auth.trackStatus, "done");
    assert.equal(hasFreshVerifierPass(readBoardEntries(swarmId), state.roster), false);

    appendPost(swarmId, { from: "verifier", text: "@coordinator PASS all green" });
    state = getSwarm(swarmId);
    assert.equal(hasFreshVerifierPass(readBoardEntries(swarmId), state.roster), true);

    appendPost(swarmId, { from: "verifier", text: "@auth FAIL src/a.ts:3 regression" });
    state = getSwarm(swarmId);
    assert.equal(state.roster.auth.trackStatus, "open");
    assert.equal(hasFreshVerifierPass(readBoardEntries(swarmId), state.roster), false);
  }));
