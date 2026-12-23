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
  const calls = () => seen.filter(x => ['delegate_task', 't3_thread_send', 'task_cancel'].includes(x.type));
  const invoke = async (type, p, { signal } = {}) => {
    const id = p.threadId ?? tasks.get(p.taskId) ?? `thread:delegated-task:${p.clientRequestId}`;
    seen.push({ type, id, p });
    if (type === 'orchestrator_capabilities') return { parentThreadId: 'parent' };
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
  await call('post_message',{body:'@dev again'});
  await wait(4);
  assert.equal(calls()[2].id,calls()[0].id);
  assert.equal(calls()[3].id,calls()[1].id);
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
  const sent = await board('post_message', {body:'@dev check boundary',kind:'handoff'});
  assert.equal(sent.ok,true);
  assert.equal(readBoardEntries(id).find(p=>p.seq===sent.seq).agent,'extra');
  for(let i=0;i<100 && calls().length<6;i++) await delay(10);
  assert.equal(calls()[5].id,state().dev.threadId);
  assert.match(calls()[5].p.message,/check boundary/);
  const closed=once(child,'close');
  child.stdin.end();
  await closed;
  assert.equal(state().extra.state,'working');
  await call('swarm',{action:'kill',name:'extra'});
  assert.equal(calls().at(-1).type,'task_cancel');
  assert.equal(seen.filter(x=>x.type==='orchestrator_capabilities').length,1);
  assert.equal(calls().at(-1).id,state().extra.threadId);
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
