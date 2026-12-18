import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { addMember, appendPost, cleanupSwarm, createSwarm, updateMember } from "../extension/store.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PANEL = path.join(__dirname, "panel.mjs");

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

function makeRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "t3-swarm-panel-test-"));
}

function startPanelProcess(root, swarmId, { extraArgs = [], extraEnv = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [PANEL, "serve", swarmId, "--port", "0", "--json", ...extraArgs], {
      env: { ...process.env, T3_SWARM_ROOT: root, ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`panel startup timeout; stderr=${err}`));
    }, 5000);
    child.stdout.on("data", (chunk) => {
      out += chunk.toString("utf8");
      const nl = out.indexOf("\n");
      if (nl !== -1) {
        clearTimeout(timer);
        resolve({ child, info: JSON.parse(out.slice(0, nl)) });
      }
    });
    child.stderr.on("data", (chunk) => {
      err += chunk.toString("utf8");
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (!out.includes("\n")) reject(new Error(`panel exited early (${code}): ${err}`));
    });
  });
}

test("panel serve exposes authentic swarm_board assets, /api/swarm, /api/frame, and cleanup stops it", async () => {
  const prevRoot = process.env.T3_SWARM_ROOT;
  const root = makeRoot();
  process.env.T3_SWARM_ROOT = root;
  let child;
  try {
    createSwarm({ id: "live-1", title: "Live Swarm", goal: "Build panel" });
    addMember("live-1", {
      name: "worker-1",
      role: "worker",
      isolation: "worktree",
      workspaceMode: "share",
      threadId: "thr_1",
      taskId: "tsk_1",
      briefSummary: "Implement backend",
    });
    appendPost("live-1", { from: "coordinator", text: "@worker-1 Implement backend", kind: "brief" });
    const shotPath = path.join(root, "live-1", "ui.png");
    fs.writeFileSync(shotPath, TINY_PNG);
    appendPost("live-1", {
      from: "worker-1",
      text: `@coordinator Done\nScreenshot: ${shotPath} | Dashboard view`,
    });
    updateMember("live-1", "worker-1", { state: "waiting", branch: "swarm/worker-1" });

    const started = await startPanelProcess(root, "live-1");
    child = started.child;
    const base = started.info.url.replace(/\/$/, "");

    for (const [p, re] of [
      ["/", /swarm-board/],
      ["/preload.js", /window\.sidecar/],
      ["/app.js", /\/api\/swarm/],
      ["/hive.js", /SwarmHive/],
      ["/styles.css", /--background/],
      ["/narrator_bootstrap.js", /narrator/],
    ]) {
      const r = await fetch(`${base}${p}`);
      assert.equal(r.status, 200, `expected 200 for ${p}`);
      assert.match(await r.text(), re);
    }

    const stateRes = await fetch(`${base}/api/swarm`);
    assert.equal(stateRes.status, 200);
    const snap = await stateRes.json();
    assert.equal(snap.swarm, "live-1");
    assert.equal(snap.title, "Live Swarm");
    assert.equal(snap.builtinOverview, true);
    assert.equal(snap.graphTab, true);
    assert.equal(snap.rawTab, true);
    assert.equal(snap.plan.goal, "Build panel");
    assert.equal(snap.members.length, 2);
    assert.equal(snap.edges.length, 2);
    assert.equal(snap.frames.length, 1);

    const sameRes = await fetch(`${base}/api/swarm?etag=${encodeURIComponent(snap.etag)}`);
    assert.equal((await sameRes.json()).unchanged, true);

    const imgRes = await fetch(`${base}/api/frame?path=${encodeURIComponent(shotPath)}`);
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.headers.get("content-type"), "image/png");
    const badImg = await fetch(`${base}/api/frame?path=${encodeURIComponent("/etc/passwd")}`);
    assert.equal(badImg.status, 404);

    // cleanupSwarm terminates the panel process automatically
    const exitPromise = new Promise((res) => child.once("exit", res));
    const cleaned = cleanupSwarm("live-1");
    assert.equal(cleaned.removed, true);
    assert.equal(cleaned.panelStopped, true);
    await exitPromise;
  } finally {
    if (child && child.exitCode === null) child.kill("SIGKILL");
    if (prevRoot === undefined) delete process.env.T3_SWARM_ROOT;
    else process.env.T3_SWARM_ROOT = prevRoot;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("panel render outputs T3 html_render-compliant HTML and escapes XSS", () => {
  const prevRoot = process.env.T3_SWARM_ROOT;
  const root = makeRoot();
  process.env.T3_SWARM_ROOT = root;
  try {
    createSwarm({
      id: "xss-1",
      title: `<script>alert("t")</script>`,
      goal: `Test <img src=x onerror=alert(1)>`,
    });
    addMember("xss-1", {
      name: "alice",
      role: "worker",
      threadId: "thr_a",
      taskId: "tsk_a",
    });
    appendPost("xss-1", { from: "coordinator", text: "@alice Check @coordinator <b>bold</b>", kind: "brief" });

    const outFile = path.join(root, "summary.html");
    execFileSync(process.execPath, [PANEL, "render", "xss-1", "--out", outFile], {
      env: { ...process.env, T3_SWARM_ROOT: root },
      encoding: "utf8",
    });
    const html = fs.readFileSync(outFile, "utf8");

    assert.doesNotMatch(html, /<script>/i);
    assert.doesNotMatch(html, /<img /i);
    assert.match(html, /&lt;script&gt;alert\(&quot;t&quot;\)&lt;\/script&gt;/);
    assert.match(html, /var\(--card\)/);
    assert.doesNotMatch(html, /100vh|height:\s*100%/i);
  } finally {
    if (prevRoot === undefined) delete process.env.T3_SWARM_ROOT;
    else process.env.T3_SWARM_ROOT = prevRoot;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("concurrent panel serve --reuse spawns only one server and watchdog exits orphans", async () => {
  const prevRoot = process.env.T3_SWARM_ROOT;
  const root = makeRoot();
  process.env.T3_SWARM_ROOT = root;
  const children = [];
  try {
    createSwarm({ id: "race-1", title: "Race Test", goal: "Single panel" });
    const started = await Promise.all(
      Array.from({ length: 4 }, () =>
        startPanelProcess(root, "race-1", {
          extraArgs: ["--reuse"],
          extraEnv: { T3_SWARM_PANEL_WATCHDOG_MS: "80" },
        }),
      ),
    );
    for (const s of started) children.push(s.child);

    const ports = new Set(started.map((s) => s.info.port));
    const pids = new Set(started.map((s) => s.info.pid));
    assert.equal(ports.size, 1, `expected 1 shared port, got ${[...ports].join(",")}`);
    assert.equal(pids.size, 1, `expected 1 shared pid, got ${[...pids].join(",")}`);
    assert.equal(started.filter((s) => s.info.reused === false).length, 1);
    assert.equal(started.filter((s) => s.info.reused === true).length, 3);

    // The 3 reusing helper processes exit cleanly on their own.
    await Promise.all(
      started
        .filter((s) => s.info.reused)
        .map((s) =>
          s.child.exitCode !== null ? Promise.resolve() : new Promise((res) => s.child.once("exit", res)),
        ),
    );

    const owner = started.find((s) => !s.info.reused);
    assert.equal(owner.child.exitCode, null);

    // Deleting state.json triggers the watchdog to self-exit the panel process.
    const ownerExit = new Promise((res) => owner.child.once("exit", res));
    fs.rmSync(path.join(root, "race-1", "state.json"), { force: true });
    await ownerExit;
  } finally {
    for (const c of children) {
      if (c && c.exitCode === null) c.kill("SIGKILL");
    }
    if (prevRoot === undefined) delete process.env.T3_SWARM_ROOT;
    else process.env.T3_SWARM_ROOT = prevRoot;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("recovery leaves another swarm on the previous port untouched", async (t) => {
  const root = makeRoot();
  const previous = process.env.T3_SWARM_ROOT;
  process.env.T3_SWARM_ROOT = root;
  t.after(() => {
    if (previous === undefined) delete process.env.T3_SWARM_ROOT;
    else process.env.T3_SWARM_ROOT = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  for (const id of ["first", "second"]) createSwarm({ id, title: id });
  const first = await startPanelProcess(root, "first");
  t.after(() => first.child.kill());
  fs.writeFileSync(path.join(root, "second", "panel.port"), String(first.info.port));
  fs.writeFileSync(path.join(root, "second", "panel.pid"), String(first.info.pid));
  const second = await startPanelProcess(root, "second", { extraArgs: ["--reuse"] });
  t.after(() => second.child.kill());
  assert.notEqual(second.info.port, first.info.port);
  for (const { info } of [first, second]) {
    const health = await fetch(`${info.url}health`);
    assert.equal(health.headers.get("x-swarm-id"), info.swarmId);
  }
});

test("readTail reads only bounded trailing bytes and whole lines", async () => {
  const { readTail } = await import("./panel.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-swarm-readtail-"));
  try {
    const f = path.join(dir, "board.jsonl");
    fs.writeFileSync(f, "a\nb\n");
    assert.equal(readTail(f, 1000), "a\nb\n");

    const lines = Array.from({ length: 50 }, (_, i) => `{"seq":${i},"body":"line ${i}"}`);
    fs.writeFileSync(f, lines.join("\n") + "\n");
    const tail = readTail(f, 200);
    assert.ok(Buffer.byteLength(tail, "utf8") <= 200);
    assert.ok(tail.length > 0);
    for (const l of tail.split("\n").filter(Boolean)) assert.ok(lines.includes(l), l);
    assert.ok(tail.endsWith(`${lines[49]}\n`));

    fs.writeFileSync(f, `{"body":"${"x".repeat(500)}"}\n`);
    assert.ok(readTail(f, 100).length > 0);
    fs.writeFileSync(f, `{"body":"${"x".repeat(500)}"}\r\n`);
    assert.ok(readTail(f, 100).endsWith("\r\n"));

    fs.writeFileSync(f, Array.from({ length: 40 }, (_, i) => `{"body":"안녕하세요 ${i}"}`).join("\n") + "\n");
    const ko = readTail(f, 97);
    assert.equal(typeof ko, "string");
    assert.ok(ko.endsWith('"안녕하세요 39"}\n'));

    assert.equal(readTail(path.join(dir, "missing.jsonl"), 100), "");
    fs.writeFileSync(f, "");
    assert.equal(readTail(f, 100), "");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
