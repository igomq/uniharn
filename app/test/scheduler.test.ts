import test from 'node:test';
import assert from 'node:assert/strict';
import { draftFromTask, draftProblem, emptyDraft, logLabel, newSessionTarget, normalizeTask, taskActions, taskInput, taskPatch, taskSessionId } from '../src/lib/scheduler.ts';
import { teamInput, type Profile, type Team } from '../src/lib/operations.ts';

const NOW = Date.UTC(2026, 10, 28, 12);
const profiles: Profile[] = [{ id: 'p1', name: 'App', cwd: '/repo/app', harnessId: 'codex' }];
const teams: Team[] = [
  { id: 't1', name: 'Review', roles: [{ name: 'Reviewer', harnessId: 'claude' }], cwd: '/repo/team' },
  { id: 't2', name: 'Pair', roles: [{ name: 'Builder', harnessId: 'codex' }], profileId: 'p1' },
  { id: 't3', name: 'Loose', roles: [{ name: 'Builder', harnessId: 'codex' }] }
];
const workspaces = [
  { workspaceId: 'w1', cwd: '/repo/workspace', activeHarnessId: 'claude' },
  { workspaceId: 'w2', cwd: '/repo/app', activeHarnessId: 'devin' },
  { workspaceId: 'w3', cwd: '/repo/bare', activeHarnessId: null }
];

const raw = (over: Record<string, unknown> = {}) => ({
  id: 'task1',
  title: 'Nightly',
  sessionId: null,
  profile: 'p1',
  steps: [{ prompt: 'Update dependencies' }],
  schedule: { type: 'manual' },
  status: 'pending',
  ...over
});

test('a task without a session keeps a null session id until the gateway starts one', () => {
  const waiting = normalizeTask(raw());
  assert.equal(waiting.sessionId, null);
  assert.equal(waiting.executionSessionId, null);
  assert.equal(taskSessionId(waiting), null);

  const started = normalizeTask(raw({ executionSessionId: 'codex:abc' }));
  assert.equal(taskSessionId(started), 'codex:abc');
  assert.equal(logLabel('session_created'), 'Session started');

  // Rows stored before new-session targets existed still read their session.
  assert.equal(taskSessionId(normalizeTask(raw({ sessionId: 'devin:s1' }))), 'devin:s1');
});

test('editing a new-session task opens the New session target with its choices', () => {
  const draft = draftFromTask(normalizeTask(raw({ workspaceId: 'w1', harness: 'claude', model: 'opus' })), NOW);
  assert.equal(draft.target, 'new');
  assert.equal(draft.sessionId, '');
  assert.equal(draft.workspaceId, 'w1');
  assert.equal(draft.harness, 'claude');
  assert.equal(draft.model, 'opus');

  const existing = draftFromTask(normalizeTask(raw({ sessionId: 'devin:s1', harness: 'devin' })), NOW);
  assert.equal(existing.target, 'session');
  assert.equal(existing.harness, '');
});

const target = (over: { workspaceId?: string; profile?: string; team?: string; harness?: string; model?: string }) =>
  newSessionTarget({ workspaceId: '', profile: '', team: '', harness: '', model: '', ...over }, workspaces, profiles, teams);

test('a workspace alone starts the new session in its folder with a picked harness and model', () => {
  const needs = 'Pick the harness and model for a new session in a workspace without a profile or team.';
  assert.equal(target({ workspaceId: 'w1' }).problem, needs);
  assert.equal(target({ workspaceId: 'w1', harness: 'codex' }).problem, needs);
  assert.equal(target({ workspaceId: 'w1', model: 'opus' }).problem, needs);
  assert.deepEqual(target({ workspaceId: 'w1', harness: 'codex', model: 'gpt-5' }), { folder: '/repo/workspace', harness: 'codex', problem: null });
  assert.deepEqual(target({ workspaceId: 'w3', harness: 'devin', model: 'swe-1' }), { folder: '/repo/bare', harness: 'devin', problem: null });

  const draft = { ...emptyDraft('', NOW, 'new'), title: 'Nightly', workspaceId: 'w1', harness: 'claude', model: 'opus', steps: [{ prompt: 'Go', requiresConfirmation: false }] };
  assert.equal(draftProblem(draft, NOW, target(draft).problem), null);
  assert.equal(draftProblem({ ...draft, model: '' }, NOW, target({ ...draft, model: '' }).problem), needs);
  const input = taskInput(draft, 'devin');
  assert.equal(input.sessionId, null);
  assert.equal(input.workspaceId, 'w1');
  assert.equal(input.profile, null);
  assert.equal(input.team, null);
  assert.equal(input.harness, 'claude');
  assert.equal(input.model, 'opus');
});

test('a new session follows the gateway: profile folder and harness first, then the team, then the workspace', () => {
  assert.deepEqual(target({ profile: 'p1' }), { folder: '/repo/app', harness: 'codex', problem: null });
  assert.deepEqual(target({ profile: 'p1', workspaceId: 'w2' }), { folder: '/repo/app', harness: 'codex', problem: null });
  assert.deepEqual(target({ team: 't1' }), { folder: '/repo/team', harness: 'claude', problem: null });
  assert.deepEqual(target({ team: 't2' }), { folder: '/repo/app', harness: 'codex', problem: null });
  assert.equal(target({ team: 't3' }).problem, 'Pick a workspace, or a profile or team with a folder.');
  assert.deepEqual(target({ team: 't3', workspaceId: 'w1' }), { folder: '/repo/workspace', harness: 'codex', problem: null });
  assert.equal(target({ profile: 'p1', workspaceId: 'w1' }).problem, "The workspace's folder differs from the profile's or team's folder.");
  assert.equal(target({ profile: 'p1', harness: 'claude' }).problem, "A new session from a profile runs on the profile's harness.");
  assert.equal(target({ team: 't1', harness: 'codex' }).harness, 'codex');
});

test('the New session target needs a workspace, profile or team', () => {
  const draft = { ...emptyDraft('', NOW, 'new'), title: 'Nightly', steps: [{ prompt: 'Go', requiresConfirmation: false }] };
  assert.equal(draftProblem(draft, NOW, target(draft).problem), 'Pick the workspace, profile or team the new session starts from.');
  assert.equal(draftProblem({ ...draft, profile: 'p1' }, NOW, target({ profile: 'p1' }).problem), null);
  // The existing-session target still needs a session and nothing else.
  assert.equal(draftProblem({ ...draft, target: 'session' }, NOW, target(draft).problem), 'Pick the session the task runs in.');
  assert.equal(draftProblem({ ...draft, target: 'session', sessionId: 'devin:s1' }, NOW, target(draft).problem), null);
});

test('a New session task is sent with a null session id and its picked harness', () => {
  const draft = { ...emptyDraft('devin:s1', NOW, 'new'), title: ' Nightly ', profile: 'p1', workspaceId: 'w1', model: 'gpt-5', steps: [{ prompt: 'Go', requiresConfirmation: false }] };
  const input = taskInput(draft, 'devin');
  assert.equal(input.sessionId, null);
  assert.equal(input.workspaceId, 'w1');
  assert.equal(input.harness, null);
  assert.equal(input.profile, 'p1');
  assert.equal(input.model, 'gpt-5');
  assert.equal(taskInput({ ...draft, harness: 'claude' }, 'devin').harness, 'claude');
});

test('an existing-session task keeps sending the session and its harness', () => {
  const draft = { ...emptyDraft('codex:s1', NOW), title: 'Nightly', steps: [{ prompt: 'Go', requiresConfirmation: false }] };
  const input = taskInput(draft, 'codex');
  assert.equal(input.sessionId, 'codex:s1');
  assert.equal(input.harness, 'codex');
  // Cleared so switching a task from a new session to an existing one drops the stale workspace on update.
  assert.equal(input.workspaceId, null);
});

test('edit is offered only before the first step runs', () => {
  assert.equal(taskActions(normalizeTask(raw())).edit, true);
  assert.equal(taskActions(normalizeTask(raw({ condition: 'awaiting_confirmation', currentStep: 1 }))).edit, false);
  assert.equal(taskActions(normalizeTask(raw({ status: 'scheduled', attempts: 1, nextRunAt: NOW }))).edit, false);
  assert.equal(taskActions(normalizeTask(raw({ condition: 'interrupted' }))).edit, false);
  assert.equal(taskActions(normalizeTask(raw({ status: 'running' }))).edit, false);
});

test('editing a released Hold task leaves its unchanged schedule out of the patch', () => {
  const released = normalizeTask(raw({ condition: null, nextRunAt: NOW, dependencyIds: ['build'] }));
  const draft = draftFromTask(released, NOW);
  draft.title = 'Nightly report';
  const patch = taskPatch(released, taskInput(draft, null));
  assert.equal(patch.title, 'Nightly report');
  assert.equal('schedule' in patch, false);

  draft.when = 'delay';
  draft.delayMinutes = 5;
  assert.deepEqual(taskPatch(released, taskInput(draft, null)).schedule, { type: 'delay', delayMs: 300000 });
});

test('a team role on the Default model is saved as null so it inherits the profile model', () => {
  const input = teamInput({ name: 'Pair', profileId: 'p1', roles: [{ name: 'Reviewer', harnessId: 'claude', model: ' ', mode: null, effort: null, instruction: '' }, { name: 'Builder', harnessId: 'codex', model: 'gpt-5' }] });
  assert.equal(input.roles[0].model, null);
  assert.equal(input.roles[1].model, 'gpt-5');
});
