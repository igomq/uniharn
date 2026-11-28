import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { createGatewayServer } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { Scheduler } from '../src/scheduler.js';
import { createSchedulerRpc, gatewaySchedulerOptions } from '../src/scheduler-rpc.js';
import { AcpHarnessAdapter } from '../src/harnesses/acp-generic.js';
import { HarnessRegistry } from '../src/harnesses/registry.js';
import { Orchestrator } from '../src/orchestrator.js';
import { launchProfile, ProfileStore, TeamStore } from '../src/presets.js';
import { WorkspaceStore } from '../src/workspaces.js';

const input = (extra = {}) => ({ title: 'Task', sessionId: 'codex:s1', steps: [{ prompt: 'Do work' }], schedule: { type: 'manual' }, ...extra });
const wait = async (predicate: () => boolean) => {
  const deadline = Date.now() + 3000;
  while (!predicate()) { if (Date.now() > deadline) throw new Error('Timed out'); await new Promise(r => setTimeout(r, 5)); }
};
const fixture = () => mkdtempSync(join(tmpdir(), 'scheduler-'));

test('RPC, dependency validation, failure blocking and manual release', async () => {
  const dir = fixture(); const calls: string[] = [];
  const rpc = createSchedulerRpc(dir, { checkTarget: () => {}, executor: async t => { calls.push(t.title); if (t.title === 'bad') throw Error('bad'); } });
  try {
    rpc.start();
    assert.equal(rpc.handle('other', {}), undefined);
    const a = (await rpc.handle('scheduler.create', input({ title: 'bad', schedule: { type: 'immediate' } })))!.task;
    const b = (await rpc.handle('scheduler.create', input({ title: 'dependent', dependencyIds: [a.id] })))!.task;
    await assert.rejects(rpc.handle('scheduler.update', { id: a.id, dependencyIds: [b.id] })!, /cycle/);
    await assert.rejects(rpc.handle('scheduler.create', input({ dependencyIds: ['missing'] }))!, /dependency/);
    await assert.rejects(rpc.handle('scheduler.delete', { id: a.id })!, /required/);
    await rpc.handle('scheduler.release', { id: b.id });
    await wait(() => rpc.scheduler.get(a.id).status === 'failed' && rpc.scheduler.get(b.id).condition === 'dependency_failed');
    assert.deepEqual(calls, ['bad']);
    assert.equal((await rpc.handle('scheduler.list', {}))!.tasks.length, 2);
    assert.equal((await rpc.handle('scheduler.cancel', { id: b.id }))!.task.status, 'canceled');
    await rpc.handle('scheduler.delete', { id: b.id });
    assert.equal((await rpc.handle('scheduler.delete', { id: a.id }))!.task.id, a.id);
  } finally { rpc.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('editing a released task keeps its release unless the schedule changes', async () => {
  const dir = fixture(); const calls: string[] = [];
  const s = new Scheduler(dir, { checkTarget: () => {}, executor: async task => { calls.push(task.title); } });
  try {
    const build = await s.create(input({ title: 'build', schedule: { type: 'manual' } }));
    const report = await s.create(input({ title: 'report', dependencyIds: [build.id], schedule: { type: 'manual' } }));
    const released = s.release(report.id);
    assert.notEqual(released.nextRunAt, null);

    const edited = await s.update(report.id, { title: 'nightly report', schedule: { type: 'manual' } });
    assert.equal(edited.title, 'nightly report');
    assert.notEqual(edited.condition, 'manual_hold');
    assert.equal(edited.status, 'pending');
    assert.notEqual(edited.nextRunAt, null);

    s.start();
    s.release(build.id);
    await wait(() => s.get(report.id).status === 'done');
    assert.deepEqual(calls, ['build', 'nightly report']);

    const delayed = await s.create(input({ title: 'delayed', schedule: { type: 'delay', delayMs: 60_000 } }));
    const held = await s.update(delayed.id, { schedule: { type: 'manual' } });
    assert.equal(held.condition, 'manual_hold');
    assert.equal(held.nextRunAt, null);
  } finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('chains run after success, confirmation, bounded retry and persistence', async () => {
  const dir = fixture(); let attempts = 0; const calls: string[] = [];
  const opts = { checkTarget: () => {}, executor: async (task: any) => { calls.push(task.title); if (task.title === 'first' && ++attempts === 1) throw Error('temporary'); } };
  const s = new Scheduler(dir, opts);
  try {
    const first = await s.create(input({ title: 'first', maxAttempts: 2, retryDelayMs: 5, schedule: { type: 'delay', delayMs: 10 } }));
    const next = await s.create(input({ title: 'next', dependencyIds: [first.id], schedule: { type: 'immediate' }, steps: [{ prompt: 'initial' }, { prompt: 'check', requiresConfirmation: true }] }));
    s.start(); await wait(() => s.get(next.id).condition === 'awaiting_confirmation');
    assert.equal(s.get(first.id).status, 'done'); assert.equal(attempts, 2);
    await assert.rejects(s.update(next.id, { title: 'changed' }), /not started/);
    s.confirm(next.id); await wait(() => s.get(next.id).status === 'done');
    assert.deepEqual(calls, ['first', 'first', 'next', 'next']);
    assert.equal(JSON.parse(readFileSync(join(dir, 'scheduler.json'), 'utf8')).length, 2);
    s.close(); const restored = new Scheduler(dir, opts); assert.equal(restored.get(next.id).status, 'done'); restored.close();
  } finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('running cancellation and shutdown interrupt without replaying work', async () => {
  const dir = fixture(); let release!: () => void; let signal!: AbortSignal;
  const opts = { checkTarget: () => {}, executor: async (_t: any, _step: any, s: AbortSignal) => { signal = s; await new Promise<void>(r => { release = r; }); } };
  const s = new Scheduler(dir, opts);
  try {
    s.start(); const one = await s.create(input({ schedule: { type: 'immediate' } }));
    await wait(() => !!release); s.cancel(one.id); assert.equal(signal.aborted, true); assert.throws(() => s.delete(one.id), /running/);
    release(); await wait(() => { try { s.delete(one.id); return true; } catch { return false; } });
    release = undefined as any;
    const two = await s.create(input({ schedule: { type: 'immediate' } })); await wait(() => !!release);
    s.close(); assert.equal(s.get(two.id).condition, 'interrupted'); release();
    const restored = new Scheduler(dir, opts); restored.start();
    await new Promise(r => setTimeout(r, 25)); assert.equal(restored.get(two.id).condition, 'interrupted'); restored.close();
  } finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
});

function mockAgent(dir: string) {
  const bin = join(dir, 'agent.cjs');
  writeFileSync(bin, `#!/usr/bin/env node
if (process.argv[2] === '--version' || process.argv[2] === 'auth') { console.log('mock'); process.exit(0); }
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const file = __dirname + '/agent-sessions.json';
const known = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
const models = {};
const held = {};
const out = x => console.log(JSON.stringify({jsonrpc:'2.0', ...x}));
const options = id => [
  { id:'model', category:'model', currentValue:models[id] ?? 'base', options:[{value:'base'},{value:'main'},{value:'child'}] },
];
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const m = JSON.parse(line);
  const p = m.params ?? {};
  const result = result => out({id:m.id,result});
  if (m.method === 'initialize') result({protocolVersion:1,agentCapabilities:{loadSession:true,sessionCapabilities:{list:{}}}});
  if (m.method === 'session/list') result({sessions:Object.entries(known).map(([sessionId,cwd])=>({sessionId,cwd}))});
  if (m.method === 'session/new') {
    const id = randomUUID(); known[id] = p.cwd; fs.writeFileSync(file,JSON.stringify(known));
    result({sessionId:id,configOptions:options(id)});
  }
  if (m.method === 'session/load') {
    if (known[p.sessionId] !== p.cwd) out({id:m.id,error:{code:-32602,message:'Wrong folder'}});
    else result({configOptions:options(p.sessionId)});
  }
  if (m.method === 'session/set_config_option') { models[p.sessionId] = p.value; result({configOptions:options(p.sessionId)}); }
  if (m.method === 'session/prompt') {
    const text = p.prompt[0].text;
    const reply = text.endsWith('env') ? JSON.stringify({ probe: process.env.UNIHARN_SCHEDULER_ENV_PROBE ?? null }) : text;
    out({method:'session/update',params:{sessionId:p.sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:reply}}}});
    if (text.endsWith('hold')) held[p.sessionId] = m.id;
    else result({stopReason:text.endsWith('refuse') ? 'refusal' : 'end_turn'});
  }
  if (m.method === 'session/cancel' && held[p.sessionId] !== undefined) {
    out({id:held[p.sessionId],result:{stopReason:'cancelled'}});
    delete held[p.sessionId];
  }
  if (m.method === 'session/delete' || m.method === 'session/unload') result({});
});
`, { mode: 0o755 });
  return bin;
}

function schedulerGateway(dir: string, bin: string, checkPath = (path: string) => path, adapterOptions: { custom?: boolean; envAllowlist?: string[] } = {}) {
  const dataDir = join(dir, 'data');
  const registry = new HarnessRegistry(dataDir);
  const adapter = new AcpHarnessAdapter({ id: 'fake', name: 'Fake', bin, acpArgs: [], ...adapterOptions });
  registry.register(adapter);
  const workspaces = new WorkspaceStore(dataDir);
  const profiles = new ProfileStore(dataDir, checkPath);
  const teams = new TeamStore(dataDir, checkPath);
  const orchestrator = new Orchestrator(registry, dataDir);
  const events: { id: string; event: string }[] = [];
  const options = gatewaySchedulerOptions(registry, workspaces, checkPath, (task, event) => { events.push({ id: task.id, event }); }, { profiles, teams, orchestrator });
  const scheduler = new Scheduler(dataDir, options);
  const close = () => { scheduler.close(); adapter.stop(); };
  return { registry, adapter, workspaces, profiles, teams, orchestrator, scheduler, events, close };
}

test('an existing busy target defers without burning retries and its scheduled turn uses the profile only once', async () => {
  const dir = fixture();
  const gateway = schedulerGateway(dir, mockAgent(dir));
  try {
    const { registry, adapter, profiles, scheduler, events } = gateway;
    const profile = profiles.create({ name: 'Profile', cwd: dir, harnessId: 'fake', model: 'main', prelude: 'project rules' });
    const session = await registry.createSession('fake', dir);
    await adapter.prompt(session.sessionId, 'manual hold');
    const task = await scheduler.create(input({ sessionId: `fake:${session.sessionId}`, profile: profile.id, schedule: { type: 'immediate' } }));
    scheduler.start();
    await wait(() => scheduler.get(task.id).logs.some(l => l.event === 'target_busy'));
    assert.equal(scheduler.get(task.id).attempts, 0);
    assert.equal(scheduler.get(task.id).status, 'scheduled');
    await adapter.cancel(session.sessionId);
    await wait(() => scheduler.get(task.id).status === 'done');
    assert.equal(session.configOptions[0].currentValue, 'main');
    const prompts = session.events.filter(e => e.update.sessionUpdate === 'user_message_chunk').map(e => e.update.content.text);
    assert.deepEqual(prompts, ['manual hold', 'project rules\n\nDo work']);
    assert.equal(events.at(-1)?.event, 'completed');
    assert.equal(await adapter.releaseIdle(() => false, 0), 1);
    assert.equal(session.loaded, false);

    const fresh = await launchProfile(registry, profile, x => x);
    const failed = await scheduler.create(input({ sessionId: `fake:${fresh.sessionId}`, profile: profile.id, steps: [{ prompt: 'refuse' }], schedule: { type: 'immediate' } }));
    await wait(() => scheduler.get(failed.id).status === 'failed');
    assert.equal(fresh.events.find(e => e.update.sessionUpdate === 'user_message_chunk')?.update.content.text, 'project rules\n\nrefuse');
    assert.match(scheduler.get(failed.id).logs.at(-1)?.message ?? '', /refusal/);
    assert.equal(events.at(-1)?.event, 'failed');
    const idle = await scheduler.create(input({ sessionId: `fake:${session.sessionId}`, schedule: { type: 'immediate' } }));
    await wait(() => scheduler.get(idle.id).status === 'done');
    assert.equal(session.loaded, true);
  } finally { gateway.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('scheduled parent model does not override models on different role harnesses', async () => {
  const dir = fixture();
  const bin = mockAgent(dir);
  const otherBin = join(dir, 'other.cjs');
  writeFileSync(otherBin, readFileSync(bin, 'utf8').replace("{value:'main'},{value:'child'}", "{value:'other'}"), { mode: 0o755 });
  const gateway = schedulerGateway(dir, bin);
  const other = new AcpHarnessAdapter({ id: 'other', name: 'Other', bin: otherBin, acpArgs: [] });
  gateway.registry.register(other);
  try {
    const parent = await gateway.registry.createSession('fake', dir);
    const team = gateway.teams.create({ name: 'Mixed', cwd: dir, roles: [
      { name: 'First', harnessId: 'fake', model: 'child' },
      { name: 'Second', harnessId: 'other', model: 'other' },
    ] });
    const task = await gateway.scheduler.create(input({ sessionId: `fake:${parent.sessionId}`, model: 'main', team: team.id, schedule: { type: 'immediate' } }));
    gateway.scheduler.start();
    await wait(() => ['done', 'failed'].includes(gateway.scheduler.get(task.id).status));
    assert.equal(gateway.scheduler.get(task.id).status, 'done');
    assert.deepEqual(Object.fromEntries(gateway.orchestrator.list().map(link => [link.harnessId, link.model])), { other: 'other', fake: 'child' });
  } finally { other.stop(); gateway.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a partial team launch cancels the started role, records the failed role and skips the configured retry', async () => {
  const dir = fixture();
  const gateway = schedulerGateway(dir, mockAgent(dir));
  try {
    const { registry, teams, orchestrator, scheduler } = gateway;
    const parent = await registry.createSession('fake', dir);
    const team = teams.create({ name: 'Team', cwd: dir, roles: [
      { name: 'Started', harnessId: 'fake' },
      { name: 'Bad model', harnessId: 'fake', model: 'unavailable' },
    ] });
    const task = await scheduler.create(input({ sessionId: `fake:${parent.sessionId}`, team: team.id, steps: [{ prompt: 'hold' }], maxAttempts: 3, retryDelayMs: 0, schedule: { type: 'immediate' } }));
    scheduler.start();
    await wait(() => scheduler.get(task.id).status === 'failed');
    const failed = scheduler.get(task.id);
    assert.equal(failed.attempts, 1);
    const [link] = orchestrator.list();
    assert.equal(orchestrator.list().length, 1);
    assert.equal(link.stopReason, 'cancelled');
    assert.equal(link.cancelled, true);
    assert.match(failed.logs.at(-1)?.message ?? '', /Bad model.*unavailable/);
    assert.ok(failed.logs.some(l => l.event === 'role_started' && l.message?.includes(link.id)));
  } finally { gateway.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a failed team role makes the step fail and names its terminal stop reason', async () => {
  const dir = fixture();
  const gateway = schedulerGateway(dir, mockAgent(dir));
  try {
    const { registry, teams, orchestrator, scheduler } = gateway;
    const parent = await registry.createSession('fake', dir);
    const team = teams.create({ name: 'Team', cwd: dir, roles: [{ name: 'Reviewer', harnessId: 'fake' }] });
    const task = await scheduler.create(input({ sessionId: `fake:${parent.sessionId}`, team: team.id, steps: [{ prompt: 'refuse' }], maxAttempts: 3, schedule: { type: 'immediate' } }));
    scheduler.start();
    await wait(() => scheduler.get(task.id).status === 'failed');
    assert.equal(scheduler.get(task.id).attempts, 1);
    assert.equal(orchestrator.list()[0]?.status, 'error');
    assert.ok(scheduler.get(task.id).logs.some(l => l.event === 'role_failed' && /Reviewer.*refusal/.test(l.message ?? '')));
  } finally { gateway.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('canceling a scheduled team drains its role and nested delegation before releasing the task', async () => {
  const dir = fixture();
  const gateway = schedulerGateway(dir, mockAgent(dir));
  try {
    const { registry, teams, orchestrator, scheduler } = gateway;
    const parent = await registry.createSession('fake', dir);
    const team = teams.create({ name: 'Team', cwd: dir, roles: [{ name: 'Lead', harnessId: 'fake' }] });
    const task = await scheduler.create(input({ sessionId: `fake:${parent.sessionId}`, team: team.id, steps: [{ prompt: 'hold' }], schedule: { type: 'immediate' } }));
    scheduler.start();
    await wait(() => orchestrator.list().length === 1);
    const root = orchestrator.list()[0];
    const nested = await orchestrator.delegate(root.childSessionId, 'fake', 'hold');
    scheduler.cancel(task.id);
    await nested.done;
    await wait(() => { try { scheduler.delete(task.id); return true; } catch { return false; } });
    assert.equal(root.stopReason, 'cancelled');
    assert.equal(nested.link.stopReason, 'cancelled');
    assert.equal(root.cancelled, true);
    assert.equal(nested.link.cancelled, true);
  } finally { gateway.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('confirmation and its retry survive restart without asking twice', async () => {
  const dir = fixture();
  let calls = 0;
  const opts = { checkTarget: () => {}, executor: async () => { if (++calls === 1) throw new Error('temporary'); } };
  const original = new Scheduler(dir, opts);
  let restored: Scheduler | undefined;
  try {
    const task = await original.create(input({ steps: [{ prompt: 'approve', requiresConfirmation: true }], maxAttempts: 2, retryDelayMs: 0, schedule: { type: 'immediate' } }));
    original.start();
    await wait(() => original.get(task.id).condition === 'awaiting_confirmation');
    original.confirm(task.id);
    original.close();
    restored = new Scheduler(dir, opts);
    restored.start();
    await wait(() => restored!.get(task.id).status === 'done');
    assert.equal(calls, 2);
    assert.equal(restored.get(task.id).logs.filter(l => l.event === 'awaiting_confirmation').length, 1);
  } finally { original.close(); restored?.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a task without a session binds one scoped session across steps and restart', async () => {
  const dir = fixture();
  let creates = 0;
  const calls: string[] = [];
  const opts = {
    checkTarget: (sessionId: string | null, workspaceId?: string, target?: any) => {
      if (!sessionId && !target?.executionSessionId) {
        assert.equal(workspaceId, 'ws_test');
        assert.equal(target?.harness, 'fake');
        assert.equal(target?.model, 'main');
      }
      return dir;
    },
    executor: async (task: any, step: any, _signal: AbortSignal, execution: any) => {
      let sessionId = task.executionSessionId;
      if (!sessionId) {
        creates++;
        sessionId = `fake:s${creates}`;
        execution.bindSession(sessionId);
      }
      calls.push(`${sessionId}:${step.prompt}`);
    },
  };
  let scheduler = new Scheduler(dir, opts);
  let restored: Scheduler | undefined;
  try {
    await assert.rejects(
      scheduler.create({ title: 'No model', sessionId: null, workspaceId: 'ws_test', harness: 'fake', steps: [{ prompt: 'one' }], schedule: { type: 'manual' } }),
      /workspace with harness and model/,
    );
    const task = await scheduler.create({
      title: 'Created', sessionId: null, workspaceId: 'ws_test', harness: 'fake', model: 'main',
      steps: [{ prompt: 'one' }, { prompt: 'two', requiresConfirmation: true }], schedule: { type: 'immediate' },
    });
    scheduler.start();
    await wait(() => scheduler.get(task.id).condition === 'awaiting_confirmation');
    assert.equal(creates, 1);
    assert.equal(scheduler.get(task.id).executionSessionId, 'fake:s1');
    scheduler.close();

    restored = new Scheduler(dir, opts);
    restored.start();
    restored.confirm(task.id);
    await wait(() => restored!.get(task.id).status === 'done');
    assert.equal(creates, 1);
    assert.deepEqual(calls, ['fake:s1:one', 'fake:s1:two']);
  } finally { scheduler.close(); restored?.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a task without a session creates one profile-scoped session and reuses it for later steps', async () => {
  const dir = fixture();
  const gateway = schedulerGateway(dir, mockAgent(dir));
  try {
    const { adapter, profiles, scheduler, events, workspaces } = gateway;
    const profile = profiles.create({ name: 'Profile', cwd: dir, harnessId: 'fake', model: 'main', prelude: 'project rules' });
    scheduler.start();
    const task = await scheduler.create(input({
      sessionId: null, profile: profile.id, steps: [{ prompt: 'first' }, { prompt: 'second' }], schedule: { type: 'immediate' },
    }));
    await wait(() => scheduler.get(task.id).status === 'done');

    const current = scheduler.get(task.id);
    assert.equal(current.sessionId, null);
    assert.equal(current.targetCwd, dir);
    assert.match(current.executionSessionId ?? '', /^fake:/);
    assert.equal(current.logs.filter(log => log.event === 'session_created').length, 1);
    const session = adapter.manager.sessions.get(current.executionSessionId!.slice('fake:'.length))!;
    assert.equal(session.configOptions.find(option => option.id === 'model')?.currentValue, 'main');
    assert.equal(session.options.prelude, 'project rules');
    assert.equal(session.preludePending, false);
    const prompts = session.events
      .filter(event => event.update.sessionUpdate === 'user_message_chunk')
      .map(event => event.update.content.text);
    assert.deepEqual(prompts, ['project rules\n\nfirst', 'second']);
    assert.ok(workspaces.list().some(workspace => workspace.sessions.some(row => row.sessionId === current.executionSessionId)));
    assert.equal(events.at(-1)?.event, 'completed');
  } finally { gateway.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a profile environment allowlist applies to a task-created session', async () => {
  const dir = fixture();
  const previous = process.env.UNIHARN_SCHEDULER_ENV_PROBE;
  process.env.UNIHARN_SCHEDULER_ENV_PROBE = 'profile-env';
  const gateway = schedulerGateway(dir, mockAgent(dir), path => path, { custom: true, envAllowlist: ['UNIHARN_SCHEDULER_ENV_PROBE'] });
  try {
    const { adapter, profiles, scheduler } = gateway;
    const profile = profiles.create({
      name: 'Environment', cwd: dir, harnessId: 'fake', envAllowlist: ['UNIHARN_SCHEDULER_ENV_PROBE'],
    });
    scheduler.start();
    const task = await scheduler.create(input({ sessionId: null, profile: profile.id, steps: [{ prompt: 'show env' }], schedule: { type: 'immediate' } }));
    await wait(() => scheduler.get(task.id).status === 'done');
    const session = adapter.manager.sessions.get(scheduler.get(task.id).executionSessionId!.slice('fake:'.length))!;
    assert.deepEqual(session.options.envAllowlist, ['UNIHARN_SCHEDULER_ENV_PROBE']);
    const reply = session.events.find(event => event.update.sessionUpdate === 'agent_message_chunk')?.update.content.text;
    assert.deepEqual(JSON.parse(reply), { probe: 'profile-env' });
  } finally {
    gateway.close();
    if (previous === undefined) delete process.env.UNIHARN_SCHEDULER_ENV_PROBE;
    else process.env.UNIHARN_SCHEDULER_ENV_PROBE = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a task without a session binds a team parent and runs roles with the team profile', async () => {
  const dir = fixture();
  const gateway = schedulerGateway(dir, mockAgent(dir));
  try {
    const { profiles, teams, orchestrator, scheduler } = gateway;
    const profile = profiles.create({ name: 'Team profile', cwd: dir, harnessId: 'fake', prelude: 'team rules' });
    const team = teams.create({ name: 'Team', cwd: dir, profileId: profile.id, roles: [{ name: 'Reviewer', harnessId: 'fake' }] });
    scheduler.start();
    const task = await scheduler.create(input({ sessionId: null, team: team.id, steps: [{ prompt: 'review' }], schedule: { type: 'immediate' } }));
    await wait(() => scheduler.get(task.id).status === 'done');

    const current = scheduler.get(task.id);
    assert.equal(current.sessionId, null);
    assert.match(current.executionSessionId ?? '', /^fake:/);
    assert.equal(current.logs.filter(log => log.event === 'session_created').length, 1);
    const [link] = orchestrator.list();
    assert.equal(link.parentSessionId, current.executionSessionId);
    assert.match(link.output ?? '', /team rules[\s\S]*review/);
    assert.ok(current.logs.some(log => log.event === 'role_completed' && log.message?.startsWith('Reviewer:')));
  } finally { gateway.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a task-created session is root-checked before launch and again before replay', async () => {
  const dir = fixture();
  const bin = mockAgent(dir);
  const allowed = schedulerGateway(dir, bin);
  let denied: ReturnType<typeof schedulerGateway> | undefined;
  try {
    const profile = allowed.profiles.create({ name: 'Profile', cwd: dir, harnessId: 'fake' });
    const pending = await allowed.scheduler.create(input({ title: 'Pending', sessionId: null, profile: profile.id }));
    const held = await allowed.scheduler.create(input({
      title: 'Held', sessionId: null, profile: profile.id, steps: [{ prompt: 'hold' }], schedule: { type: 'immediate' },
    }));
    assert.equal(pending.targetCwd, dir);
    allowed.scheduler.start();
    await wait(() => !!allowed.scheduler.get(held.id).executionSessionId && allowed.scheduler.get(held.id).logs.some(log => log.event === 'running'));
    const executionSessionId = allowed.scheduler.get(held.id).executionSessionId;
    allowed.close();

    denied = schedulerGateway(dir, bin, () => { throw new Error('Outside current roots'); });
    denied.scheduler.start();
    denied.scheduler.release(pending.id);
    denied.scheduler.release(held.id);
    await wait(() => denied!.scheduler.get(pending.id).status === 'failed' && denied!.scheduler.get(held.id).status === 'failed');
    assert.match(denied.scheduler.get(pending.id).logs.at(-1)?.message ?? '', /Outside current roots/);
    assert.match(denied.scheduler.get(held.id).logs.at(-1)?.message ?? '', /Outside current roots/);
    assert.equal(denied.scheduler.get(held.id).executionSessionId, executionSessionId);
    assert.equal(denied.adapter.manager.sessions.size, 0);
  } finally {
    allowed.close(); denied?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a restored unscoped task reloads its checked folder and revalidates current roots before submitting', async () => {
  const dir = fixture();
  const bin = mockAgent(dir);
  const first = schedulerGateway(dir, bin);
  let restored: ReturnType<typeof schedulerGateway> | undefined;
  let denied: ReturnType<typeof schedulerGateway> | undefined;
  try {
    const session = await first.registry.createSession('fake', dir);
    const sessionId = `fake:${session.sessionId}`;
    const runnable = await first.scheduler.create(input({ sessionId }));
    const blocked = await first.scheduler.create(input({ sessionId }));
    assert.equal(runnable.targetCwd, dir);
    first.close();
    restored = schedulerGateway(dir, bin);
    restored.scheduler.start();
    restored.scheduler.release(runnable.id);
    await wait(() => restored!.scheduler.get(runnable.id).status === 'done');
    restored.close();
    denied = schedulerGateway(dir, bin, () => { throw new Error('Outside current roots'); });
    denied.scheduler.start();
    denied.scheduler.release(blocked.id);
    await wait(() => denied!.scheduler.get(blocked.id).status === 'failed');
    assert.match(denied.scheduler.get(blocked.id).logs.at(-1)?.message ?? '', /Outside current roots/);
    assert.equal(denied.adapter.sessionCwd(session.sessionId), undefined);
  } finally { first.close(); restored?.close(); denied?.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('authenticated scheduler RPCs enforce roots and report one terminal queue notification', { timeout: 10000 }, async () => {
  const dir = fixture(); const bin = mockAgent(dir);
  const root = join(dir, 'allowed'); const other = join(root, 'other'); const outside = join(dir, 'outside');
  for (const path of [root, other, outside]) mkdirSync(path);
  writeFileSync(join(dir, 'agent-sessions.json'), JSON.stringify({ 'outside-session': outside }));
  const dataDir = join(dir, 'data'); const seed = new Scheduler(dataDir, { checkTarget: () => {}, executor: async () => {} });
  const task = await seed.create(input()); seed.close();
  const config = loadConfig({ argv: ['node', 'uniharn', 'gateway', '--data-dir', dataDir, '--host', '127.0.0.1', '--devin', bin, '--port', '0', '--roots', root, '--strict-roots'], env: { ...process.env, UNIHARN_TOKEN: 'test-token' }, detectTailscale: () => null, detectMagicDns: () => null });
  const server = createGatewayServer(config); let ws: WebSocket | undefined;
  try {
    const [{ port }] = await server.start(); ws = new WebSocket(`ws://127.0.0.1:${port}/ws`); await once(ws, 'open');
    let next = 0;
    const request = (type: string, params: any = {}) => new Promise<any>((resolve, reject) => {
      const id = ++next; const timer = setTimeout(() => reject(Error(`RPC timeout: ${type}`)), 3000);
      const listener = (raw: any) => { const msg = JSON.parse(String(raw)); if (msg.type === 'response' && msg.id === id) { clearTimeout(timer); ws!.off('message', listener); resolve(msg); } };
      ws!.on('message', listener); ws!.send(JSON.stringify({ id, type, ...params }));
    });
    assert.equal((await request('scheduler.list')).ok, false);
    assert.equal((await request('hello', { token: 'test-token' })).ok, true);
    const listing = await request('scheduler.list'); assert.equal(listing.result.tasks[0].id, task.id);
    const canceled = await request('scheduler.cancel', { taskId: task.id }); assert.equal(canceled.result.task.status, 'canceled');
    const role = { name: 'Reviewer', harnessId: 'devin' };
    const team = (await request('teams.create', { team: { name: 'Team', cwd: root, roles: [role] } })).result.team;
    for (const [method, params] of [
      ['profiles.create', { profile: { name: 'Rejected', cwd: outside, harnessId: 'devin' } }],
      ['teams.create', { team: { name: 'Rejected', cwd: outside, roles: [role] } }],
      ['teams.start', { teamId: team.id, task: 'review', sessionId: 'outside-session' }],
      ['orchestration.delegate', { cwd: root, harnessId: 'devin', task: 'review', sessionId: 'outside-session' }],
      ['scheduler.create', { task: input({ sessionId: 'outside-session' }) }],
    ] as const) {
      const blocked = await request(method, params);
      assert.equal(blocked.error, 'Path is outside allowed roots', method);
    }
    const { session, workspaceId } = (await request('session.create', { cwd: root })).result;
    assert.equal((await request('session.create', { cwd: other, workspaceId })).error, 'Session folder does not match workspace');
    const scheduled = [];
    for (const [prompt, status] of [['work', 'done'], ['refuse', 'failed']]) {
      const response = await request('scheduler.create', { task: input({ sessionId: session.sessionId, workspaceId, steps: [{ prompt }], schedule: { type: 'immediate' } }) });
      assert.equal(response.ok, true, response.error);
      scheduled.push(response.result.task.id);
      let current;
      const deadline = Date.now() + 3000;
      do {
        const { result } = await request('scheduler.list', { workspaceId });
        current = result.tasks.find((row: any) => row.id === response.result.task.id);
        if (current?.status === status) break;
        await new Promise(resolve => setTimeout(resolve, 5));
      } while (Date.now() < deadline);
      assert.equal(current?.status, status);
    }
    const notifications = (await request('notifications.list')).result.notifications;
    const terminal = notifications.filter((row: any) => ['task_completed', 'execution_failed'].includes(row.type));
    assert.equal(terminal.length, 2);
    for (const row of terminal) assert.equal(row.route, '#/tasks?session=' + encodeURIComponent(session.sessionId));
    assert.ok(terminal.some((row: any) => row.dedupKey.startsWith(`scheduler:${scheduled[0]}:completed:`) && row.safeBody === 'A scheduled task finished.'));
    assert.ok(terminal.some((row: any) => row.dedupKey.startsWith(`scheduler:${scheduled[1]}:failed:`) && row.body.includes('refusal')));
  } finally { ws?.terminate(); await server.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('authenticated scheduler RPCs create sessions for profile, workspace and team targets', { timeout: 15000 }, async () => {
  const dir = fixture();
  const bin = mockAgent(dir);
  const root = join(dir, 'allowed');
  mkdirSync(root);
  const dataDir = join(dir, 'data');
  const config = loadConfig({ argv: ['node', 'uniharn', 'gateway', '--data-dir', dataDir, '--host', '127.0.0.1', '--devin', bin, '--port', '0', '--roots', root, '--strict-roots'], env: { ...process.env, UNIHARN_TOKEN: 'test-token' }, detectTailscale: () => null, detectMagicDns: () => null });
  const server = createGatewayServer(config);
  let ws: WebSocket | undefined;
  try {
    const [{ port }] = await server.start();
    ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await once(ws, 'open');
    let next = 0;
    const request = (type: string, params: any = {}) => new Promise<any>((resolve, reject) => {
      const id = ++next;
      const timer = setTimeout(() => reject(Error(`RPC timeout: ${type}`)), 3000);
      const listener = (raw: any) => {
        const msg = JSON.parse(String(raw));
        if (msg.type === 'response' && msg.id === id) {
          clearTimeout(timer);
          ws!.off('message', listener);
          resolve(msg);
        }
      };
      ws!.on('message', listener);
      ws!.send(JSON.stringify({ id, type, ...params }));
    });
    const waitForTask = async (id: string) => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const tasks = (await request('scheduler.list')).result.tasks;
        const task = tasks.find((row: any) => row.id === id);
        if (task && ['done', 'failed', 'canceled'].includes(task.status)) return task;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      throw new Error(`Task did not finish: ${id}`);
    };

    assert.equal((await request('hello', { token: 'test-token' })).ok, true);
    const profile = (await request('profiles.create', {
      profile: { name: 'Automation', cwd: root, harnessId: 'devin', model: 'main', prelude: 'profile rules' },
    })).result.profile;
    const team = (await request('teams.create', {
      team: { name: 'Automation team', cwd: root, roles: [{ name: 'Reviewer', harnessId: 'devin' }] },
    })).result.team;

    const profileId = (await request('scheduler.create', {
      task: { title: 'Profile task', sessionId: null, profile: profile.id, steps: [{ prompt: 'profile work' }], schedule: { type: 'immediate' } },
    })).result.task.id;
    const profileTask = await waitForTask(profileId);
    assert.equal(profileTask.status, 'done');
    assert.equal(profileTask.sessionId, null);
    assert.equal(profileTask.targetCwd, root);
    assert.ok(profileTask.executionSessionId);
    assert.equal(profileTask.logs.filter((log: any) => log.event === 'session_created').length, 1);
    const bySession = (await request('scheduler.list', { sessionId: profileTask.executionSessionId })).result.tasks;
    assert.deepEqual(bySession.map((task: any) => task.id), [profileId]);

    const workspace = (await request('workspaces.create', { cwd: root, harnessId: 'devin' })).result.workspace;
    const workspaceId = (await request('scheduler.create', {
      task: {
        title: 'Workspace task', sessionId: null, workspaceId: workspace.workspaceId, harness: 'devin', model: 'main',
        steps: [{ prompt: 'workspace work' }], schedule: { type: 'immediate' },
      },
    })).result.task.id;
    const workspaceTask = await waitForTask(workspaceId);
    assert.equal(workspaceTask.status, 'done');
    assert.equal(workspaceTask.workspaceId, workspace.workspaceId);
    assert.ok(workspaceTask.executionSessionId);
    assert.notEqual(workspaceTask.executionSessionId, profileTask.executionSessionId);

    const teamId = (await request('scheduler.create', {
      task: { title: 'Team task', sessionId: null, team: team.id, steps: [{ prompt: 'team work' }], schedule: { type: 'immediate' } },
    })).result.task.id;
    const teamTask = await waitForTask(teamId);
    assert.equal(teamTask.status, 'done');
    assert.ok(teamTask.executionSessionId);
    assert.ok(teamTask.logs.some((log: any) => log.event === 'role_completed' && log.message?.startsWith('Reviewer:')));

    const confirmId = (await request('scheduler.create', {
      task: { title: 'Confirm first', sessionId: null, profile: profile.id, steps: [{ prompt: 'confirm before session', requiresConfirmation: true }], schedule: { type: 'immediate' } },
    })).result.task.id;
    let awaiting: any;
    const confirmDeadline = Date.now() + 3000;
    do {
      awaiting = (await request('scheduler.list')).result.tasks.find((row: any) => row.id === confirmId);
      if (awaiting?.condition === 'awaiting_confirmation') break;
      await new Promise(resolve => setTimeout(resolve, 10));
    } while (Date.now() < confirmDeadline);
    assert.equal(awaiting?.condition, 'awaiting_confirmation');

    const workspaces = (await request('workspaces.list')).result.workspaces;
    const attached = workspaces.flatMap((workspace: any) => workspace.sessions);
    assert.ok(attached.some((row: any) => row.sessionId === profileTask.executionSessionId));
    assert.ok(attached.some((row: any) => row.sessionId === workspaceTask.executionSessionId));
    assert.ok(attached.some((row: any) => row.sessionId === teamTask.executionSessionId));
    const notifications = (await request('notifications.list')).result.notifications;
    const terminal = notifications.filter((row: any) => ['task_completed', 'execution_failed'].includes(row.type));
    assert.equal(terminal.length, 3);
    assert.ok(terminal.some((row: any) => row.dedupKey.startsWith(`scheduler:${profileId}:completed:`)
      && row.sessionId === profileTask.executionSessionId
      && row.route === '#/tasks?session=' + encodeURIComponent(profileTask.executionSessionId)));
    const confirmation = notifications.find((row: any) => row.dedupKey.startsWith(`scheduler:${confirmId}:awaiting_confirmation:`));
    assert.equal(confirmation?.sessionId, null);
    assert.equal(confirmation?.route, '#/tasks');
    await request('scheduler.cancel', { taskId: confirmId });
  } finally { ws?.terminate(); await server.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('absolute schedules survive restart and failed atomic writes do not change the queue', async () => {
  const dir = fixture(); let calls = 0;
  const opts = { checkTarget: () => {}, executor: async () => { calls++; } };
  try {
    const s = new Scheduler(dir, opts);
    const task = await s.create(input({ schedule: { type: 'at', at: Date.now() + 100 } }));
    assert.equal(task.status, 'scheduled'); s.close();
    const restored = new Scheduler(dir, opts); restored.start();
    assert.equal(calls, 0); await wait(() => restored.get(task.id).status === 'done'); assert.equal(calls, 1); restored.close();
    const badDir = join(dir, 'bad'); const failed = new Scheduler(badDir, opts);
    mkdirSync(join(badDir, 'scheduler.json'));
    await assert.rejects(failed.create(input()), /EISDIR|ENOTDIR|EEXIST/);
    assert.deepEqual(failed.list(), []); failed.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
