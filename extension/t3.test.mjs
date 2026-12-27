import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { createT3Bridge } from './t3-bridge.js';
import { openCodeSessions } from './opencode.js';
import { setTimeout as delay } from 'node:timers/promises';
import { createT3SwarmExtension } from './index.js';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { getSwarm, readBoardEntries } from './store.js';

// Both hosts use the same native MCP contract; no T3 database or service is needed.
for (const remote of [false, true]) test(`${remote ? 'AGY' : 'OpenCode'} delegates visible T3 children, resumes, verifies and cancels`, async t => {
  const root = fs.mkdtempSync(path.resolve('.smoke-'));
  const env = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
    Object.assign(process.env, env);
    fs.rmSync(root, { recursive: true, force: true });
  });
  process.env.T3_SWARM_ROOT = path.join(root, 'boards');
  const tools = {}, hooks = {}, seen = [], tasks = new Map();
  let stillRunning = false;
  const calls = () => seen.filter(x => ['delegate_task', 't3_thread_send', 'task_cancel'].includes(x.type));
  const invoke = async (type, p, { signal } = {}) => {
    const id = p.threadId ?? tasks.get(p.taskId) ?? `thread:delegated-task:${p.clientRequestId}`;
    seen.push({ type, id, p });
    if (type === 'orchestrator_capabilities') return { parentThreadId: 'parent' };
    if (type === 't3_thread_send' && p.mode === 'auto' && p.message.includes('deny-wake') && !p.message.includes('retry-wake')) {
      throw new Error('wake denied');
    }
    if (type === 't3_thread_send' && (p.mode === 'steer' || (p.mode === 'auto' && stillRunning))) {
      const runId = [...tasks].findLast(([, thread]) => thread === id)[0];
      if (p.message.includes('reject-this')) return { threadId: id, runId: 'stale', delivery: 'steered' };
      if (p.message.includes('already-queued')) return { threadId: id, runId: 'next', delivery: 'queued' };
      return { threadId: id, runId, delivery: 'steered' };
    }
    if (type === 'delegate_task' || type === 't3_thread_send') {
      const taskId = `node:delegated-task:${p.clientRequestId}`;
      tasks.set(taskId, id);
      return { taskId, childThreadId: id, threadId: id, runId: taskId };
    }
    if (type === 't3_thread_wait') {
      if (seen.some(x => x.id === id && x.p.task?.startsWith('Assignment: hang'))) return new Promise((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason), { once: true }));
      await delay(10);
      return { status: 'completed' };
    }
    if (type === 'task_status') {
      const review = seen.some(x => x.id === id && x.p.role === 'review');
      return { childThreadId: id, childRunId: p.taskId, status: 'completed',
        summary: review ? 'PASS @coordinator checked' : '[done] @coordinator done' };
    }
    assert.equal(type, 'task_cancel');
    return {};
  };
  const t3 = createT3Bridge({ invoke });
  const bridge = remote ? { coordinatorRuntime: 'agy', directory: root, t3For: () => t3 } : openCodeSessions({
    location: { directory: root }, permission: { async assert() {} },
    session: { async get() { return { permissions: [{ action: 't3-code-1234567890abcdef_*', effect: 'allow' }] }; } },
  });
  bridge.bindCall?.({ sessionID: 'ses_test', tool: { async call(name, args) {
    assert.match(name, /^t3-code-1234567890abcdef_/);
    return { output: await invoke(name.slice('t3-code-1234567890abcdef_'.length), args) };
  } } });
  createT3SwarmExtension({ bridge, autoPanel:false, monitorIntervalMs:0 })({ registerTool(tool){tools[tool.name]=tool}, on(k,f){hooks[k]=f} });
  t.after(hooks.session_shutdown);
  async function call(name, input) {
    const result = await tools[name].execute('test',input,AbortSignal.timeout(10000),undefined,{sessionID:remote?'agy:test':'ses_test'});
    assert.equal(result.details.ok,true,result.details.error); return result.details;
  }
  const {swarm_id:id}=await call('swarm',{action:'title',title:'Visible'});
  const state=()=>getSwarm(id).roster;
  const wait=async n=>{
    for(let i=0;i<200;i++){
      if(calls().length===n && state().dev.state==='waiting' && state().verifier?.state==='waiting')return;
      await delay(25);
    }
    assert.fail(JSON.stringify(state()));
  };
  const add=await call('swarm',{action:'add',name:'dev',brief:'Check',runtime:remote?'opencode':'agy',model:remote?'demo/chat#high':'gemini'});
  assert.match(add.spawned[0].threadId,/^thread:delegated-task:/);
  await wait(2);
  assert.equal(calls()[0].type,'delegate_task');
  if(remote) assert.equal(calls()[0].p.target.options.variant,'high');
  else assert.equal(calls()[0].p.target.driverKind,'antigravity');
  const before = state().dev;
  const denied = await call('post_message',{body:'@dev deny-wake'});
  assert.equal(denied.wakes[0].status, 'wake_failed');
  assert.equal(state().dev.state, 'waiting');
  assert.equal(state().dev.lastReadSeq, before.lastReadSeq);
  await call('post_message',{body:'@dev retry-wake'});
  await wait(5);
  assert.equal(calls()[2].id,calls()[0].id);
  assert.equal(calls()[2].p.mode, 'auto');
  assert.equal(calls()[4].id,calls()[1].id);
  const resumedTask = state().dev.taskId;
  assert.notEqual(resumedTask, before.taskId);
  stillRunning = true;
  await call('post_message',{body:'@dev still running'});
  await wait(7);
  stillRunning = false;
  assert.equal(state().dev.taskId, resumedTask);
  assert.equal(state().dev.lastError, '');
  assert.ok((await call('swarm',{action:'status'})).ready_to_complete);
  await call('swarm',{action:'add',name:'extra',brief:'hang'});
  const child = spawn(process.execPath, ['scripts/agy-mcp.mjs'], {
    env: { ...process.env, T3CODE_THREAD_ID: state().extra.threadId, T3_SWARM_CLI_THREAD: '' },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  t.after(() => child.kill());
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function board(name, args = {}) {
    child.stdin.write(JSON.stringify({ jsonrpc:'2.0', id:1, method:'tools/call', params:{name, arguments:args} })+'\n');
    const {result} = JSON.parse((await lines.next()).value);
    return JSON.parse(result.content[0].text);
  }
  assert.equal((await board('read_board')).viewer, 'extra');
  assert.equal((await board('swarm', {action:'complete'})).ok, false);
  assert.equal((await board('post_message', {body:'[done] premature'})).ok, false);
  assert.equal((await board('swarm_wait')).status, 'no_new_messages');
  assert.equal(state().extra.state, 'working');
  const taskId = state().extra.taskId;
  const first = await call('post_message', { body: '@extra first change' });
  assert.equal(first.wakes[0].status, 'steer_pending');
  await call('post_message', { body: 'unrelated noise' });
  const second = await call('post_message', { body: '@extra second change' });
  await delay(300);
  const steers = () => calls().filter(c => c.p.mode === 'steer');
  assert.equal(steers().length, 1);
  assert.match(steers()[0].p.message, /first change[\s\S]*second change/);
  assert.doesNotMatch(steers()[0].p.message, /unrelated noise/);
  assert.equal(state().extra.lastWakeSeq, second.seq);
  assert.equal(state().extra.taskId, taskId);
  assert.equal((await board('swarm_wait')).status, 'no_new_messages');
  const rejected = await call('post_message', { body: '@extra reject-this' });
  await delay(300);
  assert.equal(steers().length, 2);
  assert.equal(state().extra.lastWakeSeq, second.seq);
  assert.deepEqual((await board('swarm_wait')).posts.map(p => p.seq), [rejected.seq]);
  const queued = await call('post_message', { body: '@extra already-queued' });
  await delay(300);
  assert.equal(state().extra.lastWakeSeq, queued.seq);
  assert.equal((await board('swarm_wait')).status, 'no_new_messages');
  await call('post_message', { body: '@extra follow up' });
  await delay(300);
  assert.match(steers().at(-1).p.message, /follow up/);
  assert.doesNotMatch(steers().at(-1).p.message, /already-queued/);
  assert.equal(state().extra.state, 'working');
  const sent = await board('post_message', {body:'@dev check boundary',kind:'handoff'});
  assert.equal(sent.ok,true);
  assert.equal(readBoardEntries(id).find(p=>p.seq===sent.seq).agent,'extra');
  const resume = () => calls().find(c => c.p.mode === 'auto' && c.p.message.includes('check boundary'));
  for(let i=0;i<100 && !resume();i++) await delay(10);
  assert.equal(resume().id,state().dev.threadId);
  const closed=once(child,'close');
  child.stdin.end();
  await closed;
  assert.equal(state().extra.state,'working');
  await call('post_message', { body: '@extra pending when killed' });
  await call('swarm',{action:'kill',name:'extra'});
  await delay(200);
  assert.equal(steers().length, 4);
  const extraCalls = calls().filter(c => c.id === state().extra.threadId);
  assert.equal(extraCalls.at(-1).type,'task_cancel');
  assert.equal(extraCalls.at(-1).p.taskId,taskId);
  assert.equal(seen.filter(x=>x.type==='orchestrator_capabilities').length,1);
  await call('swarm',{action:'complete'});
});

test('T3 does not route across sessions or dispatch to an unavailable provider', async () => {
  const bridge = openCodeSessions({ location: {}, session: { get: async () => ({ permissions: [
    { action: 't3-code-1111111111111111_*', effect: 'deny' },
    { action: 't3-code-2222222222222222_*', effect: 'allow' },
  ] }) } });
  const names = [];
  bridge.bindCall({ sessionID: 'a', tool: { async call(name) {
    names.push(name);
    return { output: { providers: [] } };
  } } });
  assert.equal(await bridge.t3For('b'), null);
  const t3 = await bridge.t3For('a');
  await assert.rejects(t3.delegateTask({ task: 'test', target: { driverKind: 'antigravity' } }), /cannot delegate/);
  assert.deepEqual(names, ['t3-code-2222222222222222_orchestrator_capabilities']);
  bridge.releaseCall('a');
  assert.equal(await bridge.t3For('a'), null);
});

test('T3 waits for settlement before reading a result and rejects stale turns', async () => {
  const calls = [];
  const bridge = createT3Bridge({ async invoke(name) {
    calls.push(name);
    if (name === 't3_thread_wait') return { timedOut: calls.length === 1, status: 'completed' };
    return { status: 'completed', childThreadId: 'child', childRunId: 'old', summary: 'PASS stale' };
  } });
  await assert.rejects(bridge.result('child', 'task', 'current', new AbortController().signal), /mismatched/);
  assert.deepEqual(calls, ['t3_thread_wait', 't3_thread_wait', 'task_status']);
});
