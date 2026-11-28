import { statSync } from 'node:fs';
import { formatScopedSessionId, loadSessionInPath, type HarnessRegistry } from './harnesses/registry.js';
import { SessionBusy, type HarnessAdapter, type HarnessId } from './harnesses/types.js';
import type { Session } from './sessions.js';
import type { Workspace, WorkspaceStore } from './workspaces.js';
import {
  launchTeam,
  profilePrelude,
  type ProfileStore,
  type ProjectProfile,
  type Team,
  type TeamRole,
  type TeamStore,
} from './presets.js';
import type { DelegationGroup, Orchestrator, SessionLink } from './orchestrator.js';
import { modelOptionOf, optionValueIds } from './subagents.js';
import { Scheduler, type SchedulerOptions } from './scheduler.js';

type TargetSelection = NonNullable<Parameters<SchedulerOptions['checkTarget']>[2]>;

interface PlannedTarget {
  cwd: string;
  harnessId: HarnessId;
  adapter: HarnessAdapter;
  model?: string;
  prelude?: string;
  workspace?: Workspace;
  team?: Team;
  profile?: ProjectProfile;
}

interface ResolvedTarget extends PlannedTarget {
  nativeId: string;
  scopedId: string;
  session: Session;
  created: boolean;
}

/** RPC facade: unknown methods return undefined, as with the other gateway RPC modules. */
export function createSchedulerRpc(dataDir: string, options: SchedulerOptions) {
  const scheduler = new Scheduler(dataDir, options);
  const id = (p: any) => { const value = p?.taskId ?? p?.id; if (typeof value !== 'string' || !value.trim()) throw new Error('taskId is required'); return value; };
  return {
    scheduler,
    start: () => scheduler.start(),
    close: () => scheduler.close(),
    handle(type: string, p: any): Promise<any> | undefined {
      if (!['scheduler.list', 'scheduler.create', 'scheduler.update', 'scheduler.delete', 'scheduler.cancel', 'scheduler.release', 'scheduler.confirm'].includes(type)) return undefined;
      return Promise.resolve().then(async () => {
        switch (type) {
          case 'scheduler.list': return {
            tasks: scheduler.list().filter(task => (!p?.workspaceId || task.workspaceId === p.workspaceId)
              && (!p?.sessionId || task.sessionId === p.sessionId || task.executionSessionId === p.sessionId)),
          };
          case 'scheduler.create': return { task: await scheduler.create(p.task ?? p) };
          case 'scheduler.update': return { task: await scheduler.update(id(p), p.patch ?? p.task ?? p) };
          case 'scheduler.delete': return { task: scheduler.delete(id(p)) };
          case 'scheduler.cancel': return { task: scheduler.cancel(id(p)) };
          case 'scheduler.release': return { task: scheduler.release(id(p)) };
          case 'scheduler.confirm': return { task: scheduler.confirm(id(p)) };
        }
      });
    },
  };
}

/** Resolve live presets and checked session paths on both admission and execution. */
export function gatewaySchedulerOptions(registry: HarnessRegistry, workspaces: WorkspaceStore, checkPath: (path: string) => string, notify: NonNullable<SchedulerOptions['notify']>, presets?: { profiles: ProfileStore; teams: TeamStore; orchestrator: Orchestrator }): SchedulerOptions {
  function presetTarget(workspaceId?: string, selection?: TargetSelection) {
    const team = selection?.team ? presets?.teams.get(selection.team) : undefined;
    if (selection?.team && !team) throw new Error('Team not found');
    const profileId = selection?.profile ?? team?.profileId;
    const profile = profileId ? presets?.profiles.get(profileId) : undefined;
    if (profileId && !profile) throw new Error('Profile not found');
    if (workspaceId && profile?.workspaceId && profile.workspaceId !== workspaceId) throw new Error('Profile workspace does not match the task');
    return { team, profile };
  }

  function executionPath(path: string, selection?: TargetSelection) {
    const cwd = checkPath(path);
    if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error('Scheduled target folder is missing or is not a directory');
    if (selection?.targetCwd && cwd !== selection.targetCwd) throw new Error('Scheduled target folder changed');
    return cwd;
  }

  function checkedWorkspace(workspaceId?: string) {
    if (!workspaceId) return undefined;
    const workspace = workspaces.get(workspaceId);
    if (!workspace) throw new Error('Workspace not found');
    return workspace;
  }

  function assertTeamHarnesses(team?: Team) {
    if (!team) return;
    for (const role of team.roles) {
      if (!registry.require(role.harnessId).info().enabled) throw new Error(`Harness ${role.harnessId} is disabled`);
    }
  }

  async function existingTarget(sessionId: string, workspaceId: string | undefined, selection?: TargetSelection): Promise<ResolvedTarget> {
    const { team, profile } = presetTarget(workspaceId, selection);

    const { adapter, harnessId, nativeId } = registry.resolveSession(sessionId);
    if (!adapter.info().enabled) throw new Error(`Harness ${harnessId} is disabled`);
    const scopedId = formatScopedSessionId(harnessId, nativeId);
    if (selection?.harness && selection.harness !== harnessId) throw new Error('Harness does not match the selected session');
    const belongs = (workspace: Workspace) => workspace.sessions.some(s => s.sessionId === scopedId && s.harnessId === harnessId);
    const requestedWorkspace = workspaceId ?? profile?.workspaceId;
    const workspace = requestedWorkspace ? workspaces.get(requestedWorkspace) : workspaces.list().find(belongs);
    if (requestedWorkspace && (!workspace || !belongs(workspace))) throw new Error('Session does not belong to workspace');
    const loaded = await loadSessionInPath(registry, sessionId, path => executionPath(path, selection), workspace?.cwd ?? selection?.targetCwd);
    if (loaded.session.folderMissing) throw new Error('Scheduled target folder was recreated after being deleted');
    if (loaded.session.subagent) throw new Error('Native subagent sessions cannot be scheduled');
    if (team?.cwd && executionPath(team.cwd, selection) !== loaded.cwd) throw new Error('Team folder does not match the session');
    if (profile) {
      if (executionPath(profile.cwd, selection) !== loaded.cwd) throw new Error('Profile folder does not match the session');
      if (!team && profile.harnessId !== harnessId) throw new Error('Profile harness does not match the session');
      if (!team && profile.envAllowlist?.length && JSON.stringify([...profile.envAllowlist].sort()) !== JSON.stringify([...(loaded.session.options.envAllowlist ?? [])].sort())) throw new Error('Profile environment does not match the selected session');
    }
    assertTeamHarnesses(team);
    return { ...loaded, scopedId, workspace, team, profile, model: selection?.model ?? profile?.model ?? undefined, created: false };
  }

  function plannedTarget(workspaceId?: string, selection?: TargetSelection): PlannedTarget {
    const { team, profile } = presetTarget(workspaceId, selection);
    const workspace = checkedWorkspace(workspaceId ?? profile?.workspaceId ?? undefined);

    let cwd: string;
    if (profile) cwd = executionPath(profile.cwd, selection);
    else if (team?.cwd) cwd = executionPath(team.cwd, selection);
    else if (workspace) cwd = executionPath(workspace.cwd, selection);
    else throw new Error('A scheduled team needs a profile, folder or workspace target');

    if (workspace && executionPath(workspace.cwd, selection) !== cwd) throw new Error('Scheduled target folder does not match the workspace');
    if (team?.cwd && executionPath(team.cwd, selection) !== cwd) throw new Error('Team folder does not match the scheduled target');

    const harnessId = profile?.harnessId ?? selection?.harness ?? team?.roles[0]?.harnessId ?? workspace?.activeHarnessId;
    if (!harnessId) throw new Error('Harness is required to create a scheduled session');
    if (selection?.harness && profile && selection.harness !== profile.harnessId) throw new Error('Harness does not match the profile');
    const adapter = registry.require(harnessId);
    if (!adapter.info().enabled) throw new Error(`Harness ${harnessId} is disabled`);
    assertTeamHarnesses(team);
    if (profile?.envAllowlist?.length) registry.assertSessionEnvAllowlist(harnessId, profile.envAllowlist);

    return { cwd, harnessId, adapter, model: selection?.model ?? profile?.model ?? undefined, prelude: profile ? profilePrelude(profile) : undefined, workspace, team, profile };
  }

  async function createTarget(plan: PlannedTarget, execution: Parameters<NonNullable<SchedulerOptions['executor']>>[3]): Promise<ResolvedTarget> {
    let session: Session | undefined;
    let scopedId: string | undefined;
    let workspace = plan.workspace;
    try {
      session = await registry.createSession(plan.harnessId, plan.cwd, {
        model: plan.model,
        prelude: plan.prelude,
        subagentModel: plan.profile?.subagentModel,
        envAllowlist: plan.profile?.envAllowlist,
      });
      scopedId = formatScopedSessionId(plan.harnessId, session.sessionId);
      workspace ??= workspaces.createOrGet(plan.cwd, { harnessId: plan.harnessId });
      workspaces.attachSession(workspace.workspaceId, { harnessId: plan.harnessId, sessionId: scopedId, title: session.title, updatedAt: session.updatedAt });
      execution.bindSession(scopedId);
    } catch (error) {
      if (session) await plan.adapter.deleteSession(session.sessionId).catch(() => plan.adapter.closeSession(session!.sessionId).catch(() => undefined));
      if (scopedId) workspaces.removeSession(scopedId);
      throw error;
    }
    return { ...plan, workspace, session, scopedId, nativeId: session.sessionId, created: true };
  }

  return {
    checkTarget: async (sessionId, workspaceId, selection) => {
      if (sessionId) return (await existingTarget(sessionId, workspaceId, selection)).cwd;
      if (selection?.executionSessionId) return (await existingTarget(selection.executionSessionId, workspaceId, selection)).cwd;
      return plannedTarget(workspaceId, selection).cwd;
    },
    notify,
    executor: async (task, step, signal, execution) => {
      const target = task.sessionId || task.executionSessionId
        ? await existingTarget(task.sessionId ?? task.executionSessionId!, task.workspaceId, task)
        : await createTarget(plannedTarget(task.workspaceId, task), execution);
      if (signal.aborted) return;

      if (target.team && presets) {
        const controller = new AbortController();
        const group: DelegationGroup = { signal: AbortSignal.any([signal, controller.signal]), pending: new Set(), children: new Set() };
        const roles: { role: TeamRole; link: SessionLink }[] = [];
        let launchError: Error | undefined;
        try {
          await launchTeam(presets.orchestrator, target.team, step.prompt, target.cwd, checkPath, target.scopedId, target.profile, {
            group,
            model: task.model,
            onLaunch(role, { link }) {
              roles.push({ role, link });
              execution.log('role_started', `${role.name} (${role.harnessId}): ${link.id}`);
            },
          });
        } catch (error) {
          launchError = error instanceof Error ? error : new Error(String(error));
          controller.abort();
        }
        await presets.orchestrator.drainDelegations(group);
        if (signal.aborted) return;
        const failures = [];
        for (const { role, link } of roles) {
          if (link.status === 'done') execution.log('role_completed', `${role.name}: ${link.id}`);
          else {
            execution.log('role_failed', `${role.name}: ${link.error ?? link.stopReason ?? 'Role failed'} (${link.id})`);
            failures.push(role.name);
          }
        }
        if (launchError) throw Object.assign(launchError, { retryable: roles.length === 0 });
        if (failures.length) throw Object.assign(new Error(`Scheduled team failed at role(s): ${failures.join(', ')}`), { retryable: false });
        return;
      }

      const session = target.session;
      if (session.running || session.permissions.size) throw new SessionBusy('Target session is busy');
      const selectedModel = task.model ?? target.profile?.model;
      if (selectedModel) {
        const model = modelOptionOf(session.configOptions);
        if (!model) throw Object.assign(new Error('Target session does not support model selection'), { retryable: false });
        const offered = optionValueIds(model);
        if (offered.length && !offered.includes(selectedModel)) throw Object.assign(new Error(`Target session does not offer model ${selectedModel}`), { retryable: false });
        if (model.currentValue !== selectedModel) await target.adapter.setConfigOption(target.nativeId, model.id, selectedModel);
      }
      if (signal.aborted) return;
      // An existing task keeps its per-turn profile prelude. A task-created session already carries
      // the profile in its persisted session options, so its first prompt consumes that prelude once.
      const prelude = task.sessionId && target.profile ? profilePrelude(target.profile) : undefined;
      await target.adapter.promptAndWait(target.nativeId, step.prompt, signal, prelude);
    },
  };
}
