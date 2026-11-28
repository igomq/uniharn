import test from 'node:test';
import assert from 'node:assert/strict';
import { draftFromTask, draftProblem, emptyDraft, logLabel, newSessionFolder, normalizeTask, taskInput, taskSessionId } from '../src/lib/scheduler.ts';
import type { Profile, Team } from '../src/lib/operations.ts';

const NOW = Date.UTC(2026, 10, 28, 12);
const profiles: Profile[] = [{ id: 'p1', name: 'App', cwd: '/repo/app', harnessId: 'codex' }];
const teams: Team[] = [
  { id: 't1', name: 'Review', roles: [{ name: 'Reviewer', harnessId: 'claude' }], cwd: '/repo/team' },
  { id: 't2', name: 'Pair', roles: [{ name: 'Builder', harnessId: 'codex' }], profileId: 'p1' },
  { id: 't3', name: 'Loose', roles: [{ name: 'Builder', harnessId: 'codex' }] }
];
const workspaces = [{ workspaceId: 'w1', cwd: '/repo/workspace' }];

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

test('a new session starts in the workspace folder, then the profile, then the team', () => {
  const folder = (over: { workspaceId?: string; profile?: string; team?: string }) =>
    newSessionFolder({ workspaceId: '', profile: '', team: '', ...over }, workspaces, profiles, teams);
  assert.equal(folder({ workspaceId: 'w1', profile: 'p1' }), '/repo/workspace');
  assert.equal(folder({ profile: 'p1', team: 't1' }), '/repo/app');
  assert.equal(folder({ team: 't1' }), '/repo/team');
  assert.equal(folder({ team: 't2' }), '/repo/app');
  assert.equal(folder({ team: 't3' }), '');
});

test('the New session target needs a profile or team and a folder', () => {
  const draft = { ...emptyDraft('', NOW, 'new'), title: 'Nightly', steps: [{ prompt: 'Go', requiresConfirmation: false }] };
  assert.equal(draftProblem(draft, NOW, ''), 'Pick the profile or team the new session starts from.');
  assert.equal(draftProblem({ ...draft, team: 't3' }, NOW, ''), 'Pick a workspace, or a profile or team with a folder.');
  assert.equal(draftProblem({ ...draft, profile: 'p1' }, NOW, '/repo/app'), null);
  // The existing-session target still needs a session and nothing else.
  assert.equal(draftProblem({ ...draft, target: 'session' }, NOW), 'Pick the session the task runs in.');
  assert.equal(draftProblem({ ...draft, target: 'session', sessionId: 'devin:s1' }, NOW), null);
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
