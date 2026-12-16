import { bindManagedNativeIdentity, hasManagedPluginExposure } from '../skills/managedPlugins.js';
import { ProviderSessionNotResumableError, providerSessionSpawnOptions } from './providerSessionPersistence.js';
import { RuntimeSkillError } from '../skills/errors.js';
import { randomUUID } from 'node:crypto';
import { InteractionError, type GrantCategory, type InteractionHost, type InteractionSnapshot, type StandingGrant } from '../interactions/types.js';
import { assertExecutionPolicyAdmission, type SessionExecutionPolicy } from '../interactions/policy.js';
import type { SessionCapabilitiesSnapshot } from '../interactions/capabilities.js';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { SessionAdmissionStore } from '../interactions/SessionAdmissionStore.js';
import { WorkspaceActivityStore, type WorkspaceActivityAttachment,
  type WorkspaceActivityExecution } from '../workspace/workspaceActivity.js';
import type { RuntimeWorkspaceActivitySnapshot, WorkspaceIdentityContext } from '../workspace/activityTypes.js';
import { resolveWorkspaceIdentity } from '../workspace/workspaceIdentity.js';
import { ProviderWorkspaceObserver } from '../workspace/providerWorkspaceObservation.js';
import type { LocalToolWorkspaceObserverFactory } from '../tools/workspaceObservation.js';
import { assertRetainedSkillContent, getRuntimeSkillContentPolicy } from '../skills/contentPolicy.js';
import type {
  AgentRuntimeService,
  ExecutionHandle,
  RuntimeEventExcerpt,
  RuntimeGuardrailResult,
  RuntimeSessionCompactionRecord,
  RuntimeSessionMaintenanceFollowThrough,
  RuntimeSessionMaintenanceRequest,
  RuntimeSessionLifecycleAction,
  RuntimeSessionLifecycleCleanupSummary,
  RuntimeSessionLifecycleContract,
  RuntimeSessionMaintenanceMarker,
  RuntimeProgressSnapshot,
  ProviderCapabilities,
  ProviderSpawnOptions,
  RuntimeRateLimitIncident,
  RuntimeRunInspection,
  RuntimeRunStatus,
  RuntimeSessionExecutionState,
  RuntimeStreamErrorCode,
  RuntimeUsageSignal,
  RuntimeWakeReason,
  SessionInfo,
  StreamEvent,
  TurnInput,
} from '../types.js';
import type { RuntimeConfig } from '../config.js';
import { asRecord, readNumber, readString } from '../usage/utils.js';
import type { WorkerPool } from '../../backends/cli/pool/WorkerPool.js';
import type { WorkerProcess } from '../../backends/cli/pool/WorkerProcess.js';
import { resolveProviderTarget } from '../providerCatalog.js';
import { targetSupportsSessionMcpServers } from '../providerContinuity.js';
import type { BackendKind } from '../../backends/cli/config.js';
import { ApiBackendManager } from '../../backends/api/runtime/ApiBackendManager.js';
import { AgentBackendManager } from '../../backends/agent/runtime/AgentBackendManager.js';
import { extractWakeReason } from './wakeReason.js';
import {
  SessionMcpServerStore,
  toSessionMcpConnection,
  toSessionMcpLaunchConfig,
  type SessionMcpDeliveryReport,
} from '../sessionMcpServers.js';
import { describeRunTarget, formatRunLogLine, type RuntimeRunLogOutcome } from './runLog.js';
import { hasReportedModelMismatch, mergeReportedModels } from './reportedModels.js';
import {
  cloneMaintenanceFollowThrough,
  cloneMaintenanceRequest,
  type RuntimeTrackedSessionMaintenanceState,
} from './sessionMaintenance.js';

type ExecutionEventName = 'event' | 'exit' | 'error';
type ExecutionListener = (...args: unknown[]) => void;
const MAX_RECENT_EVENTS = 12;
const MAX_MAINTENANCE_MARKERS = 12;
const MAX_MAINTENANCE_HISTORY_ENTRIES = 12;
const MAX_STREAM_REPLAY_EVENTS = 128;

interface PoolExecutionLike {
  alive?: boolean;
  busy?: boolean;
  streamMessage?(message: string | TurnInput): AsyncGenerator<StreamEvent>;
  on?(event: ExecutionEventName, listener: ExecutionListener): unknown;
  off?(event: ExecutionEventName, listener: ExecutionListener): unknown;
}

export interface RuntimeObservedStreamEventEntry {
  seq: number;
  event: StreamEvent;
}

type RuntimeObservedStreamListener = (entry: RuntimeObservedStreamEventEntry) => void;

interface RuntimeObservedStreamState {
  nextSeq: number;
  entries: RuntimeObservedStreamEventEntry[];
  listeners: Set<RuntimeObservedStreamListener>;
  updatedAt: string | null;
  terminal: boolean;
}

export interface RuntimeTrackedSessionStateSnapshot {
  workspaceActivity?: RuntimeWorkspaceActivitySnapshot;
  state: RuntimeSessionExecutionState;
  wake: RuntimeWakeReason | null;
  maintenance: RuntimeTrackedSessionMaintenanceState;
  currentRun?: RuntimeRunInspection;
  lastRun?: RuntimeRunInspection;
  progress?: RuntimeProgressSnapshot;
  recentEvents: RuntimeEventExcerpt[];
}

class CliExecutionHandle implements ExecutionHandle {
  constructor(
    private readonly worker: PoolExecutionLike,
    private readonly onKill: () => void,
  ) {}

  get active(): boolean {
    return this.worker.alive === true;
  }

  get busy(): boolean {
    return this.worker.busy === true;
  }

  streamMessage(message: string | TurnInput): AsyncGenerator<StreamEvent> {
    if (!this.worker.streamMessage) {
      throw new Error('Execution handle does not support streamMessage');
    }
    return this.worker.streamMessage(message);
  }

  kill(): void {
    this.onKill();
  }

  on(event: ExecutionEventName, listener: ExecutionListener): this {
    this.worker.on?.(event, listener);
    return this;
  }

  off(event: ExecutionEventName, listener: ExecutionListener): this {
    this.worker.off?.(event, listener);
    return this;
  }
}

export class RuntimeSessionReplacementError extends Error {
  constructor(readonly code: 'worker_stop_unconfirmed' | 'session_replacement_cancelled') {
    super(code === 'worker_stop_unconfirmed' ? 'The previous worker did not confirm shutdown' : 'Session replacement was cancelled');
    this.name = 'RuntimeSessionReplacementError';
  }
}

export class RuntimeSessionManager {
  private readonly interactionHosts = new Map<string, InteractionHost>();
  private readonly executionPolicies = new Map<string, SessionExecutionPolicy>();
  private readonly browserIntegrations = new Map<string, boolean>();
  private readonly admissions?: SessionAdmissionStore;

  assertSessionControlAdmission(sessionId: string, host?: InteractionHost, policy?: SessionExecutionPolicy,
    nativeId?: string, providerName?: string): void {
    const binding = this.getSessionBinding?.(sessionId);
    const provider = providerName ?? binding?.providerName;
    const resumeId = nativeId ?? binding?.providerSessionId;
    const requirements = [this.admissions?.get(`session:${sessionId}`),
      ...(provider && resumeId ? [this.admissions?.get(`native:${provider}:${resumeId}`)] : [])];
    const effectiveHost = host ?? this.interactionHosts.get(sessionId);
    const effectivePolicy = policy ?? this.executionPolicies.get(sessionId);
    if (requirements.some(marker => marker && (!effectiveHost || marker.requiresPolicy && !effectivePolicy))) {
      throw new InteractionError('interaction_admission_required', 'Re-negotiate this session with interactionHost and its executionPolicy after Runtime restart.');
    }
    if (!this.admissions && effectiveHost) throw new InteractionError('interaction_unsupported', 'Durable session admission storage is unavailable.');
  }

  getExecutionPolicy(sessionId: string): SessionExecutionPolicy | undefined {
    const policy = this.executionPolicies.get(sessionId);
    return policy ? structuredClone(policy) : undefined;
  }

  getInteractionHost(sessionId: string): InteractionHost | undefined {
    const host = this.interactionHosts.get(sessionId);
    return host ? structuredClone(host) : undefined;
  }

  assertExecutionPolicySupport(policy: SessionExecutionPolicy | undefined, providerName: string,
    providerInstanceId?: string, providerBackend?: BackendKind): void {
    if (!policy) return;
    const capabilities = this.getCapabilities(providerName, providerInstanceId, providerBackend).sessionCapabilities;
    if (!capabilities?.executionPolicy) {
      throw new InteractionError('interaction_unsupported', 'This provider target cannot verify the requested execution policy.');
    }
    const access = policy.mode === 'explicit' ? policy.access : policy.constraints.maxAccess;
    const network = policy.mode === 'explicit' ? policy.network : policy.constraints.network;
    if (capabilities.admissibleCeilings
      && !capabilities.admissibleCeilings.some(ceiling => ceiling.access === access && ceiling.network === network)) {
      throw new InteractionError('interaction_unsupported', 'This provider target cannot enforce the requested access or network limit.');
    }
  }

  getBrowserIntegration(sessionId: string): boolean | undefined {
    return this.browserIntegrations.get(sessionId);
  }

  assertBrowserIntegrationSupport(enabled: boolean | undefined, providerName: string,
    providerInstanceId?: string, providerBackend?: BackendKind): void {
    if (enabled === undefined) return;
    if (!this.getCapabilities(providerName, providerInstanceId, providerBackend).sessionCapabilities?.browserIntegration) {
      throw new InteractionError('interaction_unsupported', 'This provider target cannot change its browser integration.');
    }
  }

  validateBrowserIntegration(sessionId: string, enabled: boolean | undefined): void {
    if (enabled !== undefined && this.get(sessionId)?.active && this.browserIntegrations.get(sessionId) !== enabled) {
      throw new InteractionError('interaction_conflict', 'Close the active worker before changing its browser integration.');
    }
  }

  validateExecutionPolicy(sessionId: string, policy: SessionExecutionPolicy | undefined): void {
    if (policy && this.get(sessionId)?.active && JSON.stringify(this.executionPolicies.get(sessionId)) !== JSON.stringify(policy)) {
      throw new InteractionError('interaction_conflict', 'Close the active worker before changing its execution policy.');
    }
  }

  async sessionCapabilities(sessionId: string, refresh: boolean): Promise<SessionCapabilitiesSnapshot> {
    const session = this.getSessionBinding?.(sessionId);
    const supported = Boolean(session && this.getCapabilities(session.providerName,
      session.providerInstanceId, session.providerBackend).sessionCapabilities?.inventory);
    const worker = this.pool.get(sessionId);
    const observation = supported && worker ? await worker.readCapabilities(refresh) : undefined;
    return { version: 1, sessionId, workerGeneration: observation && worker ? worker.generation : null, supported,
      ...(observation ? { observation } : { reason: supported ? 'no_live_observation' : 'provider_target_unsupported' }) };
  }

  assertInteractionSupport(host: InteractionHost | undefined, providerName: string,
    providerInstanceId?: string, providerBackend?: BackendKind): void {
    if (!host) return;
    const supported = this.getCapabilities(providerName, providerInstanceId, providerBackend).interactions;
    if (!supported || host.kinds.some(kind => !supported.kinds.includes(kind))) {
      throw new InteractionError('interaction_unsupported', 'This provider target cannot host the requested native interactions.');
    }
  }

  validateInteractionHost(sessionId: string, host: InteractionHost | undefined): void {
    if (!host) return;
    const current = this.interactionHosts.get(sessionId);
    if (this.get(sessionId)?.active && JSON.stringify(current) !== JSON.stringify(host)) {
      throw new InteractionError('interaction_conflict', 'Close the active worker before changing its interaction host.');
    }
  }

  interactionSnapshot(sessionId: string): InteractionSnapshot {
    const grants = this.pool.existingStandingGrants?.(sessionId);
    return this.pool.get(sessionId)?.interactions?.snapshot() ?? {
      version: 1, sessionId, workerGeneration: null, revision: 0, interactions: [],
      ...(grants ? { standingGrants: grants.list() } : {}),
    };
  }

  /** ADR-055: ends the session's standing grants (one category, or all) and returns the new snapshot. */
  revokeStandingGrants(sessionId: string, category?: GrantCategory): InteractionSnapshot {
    this.pool.existingStandingGrants?.(sessionId)?.revoke(category);
    return this.interactionSnapshot(sessionId);
  }

  forgetStandingGrants(sessionId: string): void {
    this.pool.forgetStandingGrants?.(sessionId);
  }

  /** ADR-055: the sessions holding standing grants, for a host's Stop after the host restarts. */
  standingGrantHolders(): Array<{ sessionId: string; standingGrants: StandingGrant[] }> {
    return this.pool.standingGrantHolders?.() ?? [];
  }

  waitForStandingGrant(signal: AbortSignal): Promise<void> {
    return this.pool.waitForStandingGrant(signal);
  }

  respondToInteraction(sessionId: string, interactionId: string, response: unknown) {
    const store = this.pool.get(sessionId)?.interactions;
    if (!store) throw new InteractionError('interaction_conflict', 'The interaction worker is no longer attached.');
    return store.respond(interactionId, response);
  }

  private readonly replacements = new Map<string, symbol>();
  private readonly workspaceAttachments = new Map<string, WorkspaceActivityAttachment>();
  private readonly workspaceExecutions = new Map<string, WorkspaceActivityExecution>();
  private readonly workspaceContexts = new Map<string, WorkspaceIdentityContext>();
  private readonly workspaceModes = new Map<string, string>();
  private readonly providerWorkspaceObservers = new Map<string, ProviderWorkspaceObserver>();
  private pendingWorkspaceProbes = 0;
  private readonly workspaceActivity = new WorkspaceActivityStore({ onChange: snapshot => {
    this.recordObservedStreamEvent(snapshot.sessionId,
      { type: 'workspace_activity', workspaceActivity: snapshot }, snapshot.observedAt);
  } });
  private readonly sessionStates = new Map<string, RuntimeTrackedSessionStateSnapshot>();

  private readonly handleOverrides = new Map<string, ExecutionHandle>();

  private readonly observedStreamStates = new Map<string, RuntimeObservedStreamState>();

  /** What the log line for a session's current run names; see `runLog.ts`. */
  private readonly runLogTargets = new Map<string, { target: string; startedAtMs: number }>();

  /** SPEC-035 descriptors: in memory only, never on `SessionInfo`. */
  readonly mcpServers = new SessionMcpServerStore();

  constructor(
    private readonly config: RuntimeConfig,
    private readonly pool: WorkerPool,
    private readonly apiBackend?: ApiBackendManager,
    private readonly agentBackend?: AgentBackendManager,
    private readonly getSessionBinding?: (sessionId: string) => SessionInfo | undefined,
  ) {
    if (config.sessionBaseDir) this.admissions = new SessionAdmissionStore(join(config.dataDir
      ?? join(config.sessionBaseDir, '..', 'data'), 'session-admissions'));
    this.apiBackend?.setWorkspaceObserver(this.createToolWorkspaceObserver);
  }

  private readonly createToolWorkspaceObserver: LocalToolWorkspaceObserverFactory = context => {
    // Capture the current lease before the tool's first asynchronous admission step.
    const lease = this.workspaceExecutions.get(context.sessionId);
    const identityContext = this.workspaceContexts.get(context.sessionId);
    if (!lease || !identityContext || resolve(context.cwd) !== resolve(identityContext.cwd)) return undefined;
    return {
      start: async (target, signal) => {
        const result = await this.probeWorkspaceIdentity(identityContext, target.path);
        if (signal.aborted) return undefined;
        if (result.reason) this.workspaceActivity.degrade(lease, 'identity_unavailable');
        if (!result.workspace) return undefined;
        const id = randomUUID();
        this.workspaceActivity.start(lease, { id, toolId: target.toolId,
          kind: target.kind, evidence: 'runtime_tool', workspaces: [result.workspace] });
        return outcome => this.workspaceActivity.complete(lease, id, outcome);
      },
      gap: (_sessionId, reason) => this.workspaceActivity.degrade(lease, reason),
    };
  };

  private async probeWorkspaceIdentity(context: WorkspaceIdentityContext, path: string) {
    if (this.pendingWorkspaceProbes >= 4) return { workspace: null, reason: 'path_unavailable' as const };
    this.pendingWorkspaceProbes++;
    try { return await resolveWorkspaceIdentity(context, path); }
    finally { this.pendingWorkspaceProbes--; }
  }

  private beginWorkspaceExecution(session: SessionInfo, executionId: string,
    target: ReturnType<typeof resolveProviderTarget>,
    requestedMode?: 'local_tools' | 'unsupported' | 'unmapped'): void {
    this.endWorkspaceExecution(session.id, 'unknown');
    const mode = requestedMode ?? (target.backend === 'api' || target.backend === 'local' ? 'local_tools'
      : target.backend === 'cli' && target.cliInstance?.commandConfig.runtime.mode !== 'native' ? 'unmapped'
        : target.backend === 'cli' && target.providerName === 'claude' ? 'provider_structured' : 'unsupported');
    let attachment = this.workspaceAttachments.get(session.id);
    const existing = this.workspaceActivity.get(session.id);
    if (!attachment || existing?.runtimeCwd !== session.cwd || this.workspaceModes.get(session.id) !== mode) {
      attachment = this.workspaceActivity.attach(session.id,
        { startupCwd: session.cwd, runtimeCwd: session.cwd },
        { status: mode === 'local_tools' || mode === 'provider_structured' ? 'partial' : 'unsupported',
          reason: mode === 'local_tools' ? 'runtime_tools_partial' : mode === 'provider_structured'
            ? 'native_tools_partial' : mode === 'unmapped'
            ? 'execution_location_unmapped' : 'provider_unverified' });
      if (!attachment) {
        this.workspaceActivity.delete(session.id);
        this.workspaceAttachments.delete(session.id);
        this.workspaceContexts.delete(session.id);
        this.workspaceModes.delete(session.id);
        return;
      }
      this.workspaceAttachments.set(session.id, attachment);
      this.workspaceModes.set(session.id, mode);
    }
    const worktree = session.origin === 'runtime' && session.workspace.kind === 'worktree'
      ? session.workspace.worktree : undefined;
    // Host tools and explicitly native selected CLI targets have a verified host mapping.
    if (mode === 'local_tools' || mode === 'provider_structured') this.workspaceContexts.set(session.id, { cwd: session.cwd, local: true,
      executionLocationId: `native:${hostname()}`,
      ...(worktree ? { managedWorktree: { path: worktree.worktreePath, sourceRepoRoot: worktree.sourceRepoRoot } } : {}) });
    else this.workspaceContexts.delete(session.id);
    const execution = this.workspaceActivity.beginExecution(attachment, executionId);
    if (execution) {
      this.workspaceExecutions.set(session.id, execution);
      const context = this.workspaceContexts.get(session.id);
      if (mode === 'provider_structured' && context) this.providerWorkspaceObservers.set(session.id,
        new ProviderWorkspaceObserver(this.workspaceActivity, execution,
          path => this.probeWorkspaceIdentity(context, path)));
    }
  }

  private endWorkspaceExecution(sessionId: string, outcome: 'cancelled' | 'unknown', detach = false): void {
    this.providerWorkspaceObservers.get(sessionId)?.dispose();
    this.providerWorkspaceObservers.delete(sessionId);
    const execution = this.workspaceExecutions.get(sessionId);
    if (execution) this.workspaceActivity.endExecution(execution, outcome);
    this.workspaceExecutions.delete(sessionId);
    if (detach) {
      this.workspaceAttachments.delete(sessionId);
      this.workspaceContexts.delete(sessionId);
      this.workspaceModes.delete(sessionId);
    }
  }

  getWorkspaceActivity(sessionId: string): RuntimeWorkspaceActivitySnapshot | undefined {
    return this.workspaceActivity.get(sessionId);
  }

  async observeProviderWorkspaceEvent(sessionId: string, event: StreamEvent,
    execution: WorkspaceActivityExecution | undefined): Promise<void> {
    // The caller must carry the server-owned execution lease across every await.
    if (!execution || this.workspaceExecutions.get(sessionId)?.executionToken !== execution.executionToken
      || execution.sessionId !== sessionId) return;
    try { await this.providerWorkspaceObservers.get(sessionId)?.observe(event); }
    catch { this.workspaceActivity.degrade(execution, 'observer_error'); }
  }

  isCurrentRun(sessionId: string, runId: string): boolean {
    return this.sessionStates.get(sessionId)?.currentRun?.id === runId;
  }

  isLatestRun(sessionId: string, runId: string): boolean {
    const tracked = this.sessionStates.get(sessionId);
    return (tracked?.currentRun?.id ?? tracked?.lastRun?.id) === runId;
  }

  getWorkspaceExecution(sessionId: string): WorkspaceActivityExecution | undefined {
    return this.workspaceExecutions.get(sessionId);
  }

  isWorkspaceExecutionCurrent(execution: WorkspaceActivityExecution): boolean {
    const current = this.workspaceExecutions.get(execution.sessionId);
    if (current) return current.observationEpoch === execution.observationEpoch
      && current.executionToken === execution.executionToken;
    // Cancellation stops observation immediately; its still-current turn may emit its terminal event.
    return this.sessionStates.get(execution.sessionId)?.currentRun?.id === execution.executionId
      && this.workspaceActivity.get(execution.sessionId)?.observationEpoch === execution.observationEpoch;
  }

  get(sessionId: string): ExecutionHandle | undefined {
    const override = this.getOverride(sessionId);
    if (override) {
      return override;
    }

    const worker = this.pool.get(sessionId) as WorkerProcess | undefined;
    if (worker) {
      return new CliExecutionHandle(worker, () => this.pool.kill(sessionId));
    }

    return this.apiBackend?.get(sessionId) || this.agentBackend?.get(sessionId);
  }

  attachExecutionHandle(
    sessionId: string,
    handle: ExecutionHandle,
  ): ExecutionHandle {
    this.replacements.delete(sessionId);
    this.handleOverrides.set(sessionId, handle);
    return handle;
  }

  detachExecutionHandle(
    sessionId: string,
    handle?: ExecutionHandle,
  ): void {
    const existing = this.handleOverrides.get(sessionId);
    if (!existing) {
      return;
    }

    if (handle && existing !== handle) {
      return;
    }

    this.handleOverrides.delete(sessionId);
  }

  spawn(
    sessionId: string,
    providerName: string,
    opts: ProviderSpawnOptions,
    providerInstanceId?: string,
    providerBackend?: BackendKind,
  ): ExecutionHandle | undefined {
    this.replacements.delete(sessionId);
    opts = providerSessionSpawnOptions(this.getSessionBinding?.(sessionId), opts);
    if (opts.providerSessionPersistence === 'ephemeral'
      && !this.getCapabilities(providerName, providerInstanceId, providerBackend)
        .providerSessionPersistence?.includes('ephemeral')) {
      throw new Error('This provider target does not support ephemeral sessions.');
    }
    const interactionHost = opts.interactionHost ?? this.interactionHosts.get(sessionId);
    const executionPolicy = opts.executionPolicy ?? this.executionPolicies.get(sessionId);
    this.assertSessionControlAdmission(sessionId, interactionHost, executionPolicy, opts.resumeSessionId, providerName);
    if (executionPolicy && (opts.permissionMode !== undefined || opts.allowedTools !== undefined)) {
      throw new InteractionError('interaction_invalid', 'Do not combine an effective executionPolicy with legacy permission controls.');
    }
    this.assertInteractionSupport(interactionHost, providerName, providerInstanceId, providerBackend);
    this.validateInteractionHost(sessionId, interactionHost);
    this.assertExecutionPolicySupport(executionPolicy, providerName, providerInstanceId, providerBackend);
    this.validateExecutionPolicy(sessionId, executionPolicy);
    assertExecutionPolicyAdmission(executionPolicy, { ...opts, interactionHost });
    const browserIntegration = opts.browserIntegration ?? this.browserIntegrations.get(sessionId);
    this.assertBrowserIntegrationSupport(browserIntegration, providerName, providerInstanceId, providerBackend);
    this.validateBrowserIntegration(sessionId, browserIntegration);
    opts = { ...opts, ...(interactionHost ? { interactionHost: structuredClone(interactionHost) } : {}),
      ...(executionPolicy ? { executionPolicy: structuredClone(executionPolicy) } : {}),
      ...(browserIntegration !== undefined ? { browserIntegration } : {}) };
    const binding = this.getSessionBinding?.(sessionId);
    if (binding) bindManagedNativeIdentity(this.config.sessionBaseDir, binding, opts.resumeSessionId ?? binding.providerSessionId);
    assertRetainedSkillContent({
      policy: getRuntimeSkillContentPolicy(), hydration: binding?.hydration, skills: binding?.skills,
      cwd: opts.cwd, sessionBaseDir: this.config.sessionBaseDir, sessionId,
    });
    const target = resolveProviderTarget(
      this.config,
      providerName,
      providerBackend && providerInstanceId
        ? `${providerBackend}/${providerInstanceId}`
        : providerInstanceId,
    );
    const recorded = this.getSessionBinding?.(sessionId)?.modelResolution;
    const normalizedOpts = recorded ? {
      ...opts, model: recorded.model,
      modelProvider: recorded.executionProvider,
      modelControls: structuredClone(recorded.controls ?? {}),
    } : opts;

    if (target.backend === 'cli') {
      const cliInstanceId = !providerInstanceId
        ? undefined
        : target.instanceId;
      const mcpServers = this.mcpServers.get(sessionId);
      const mcpLaunch = mcpServers.length > 0 && this.supportsSessionMcpServers(target, providerName, cliInstanceId)
        ? toSessionMcpLaunchConfig(mcpServers)
        : undefined;
      const rollback = interactionHost ? this.admissions!.stage(`session:${sessionId}`, Boolean(executionPolicy)) : undefined;
      let worker: WorkerProcess | undefined;
      try {
        worker = (mcpLaunch ? this.pool.spawn(
          sessionId,
          providerName,
          { ...normalizedOpts, mcpServers: mcpLaunch.servers },
          cliInstanceId,
          mcpLaunch.env,
        )
          : this.pool.spawn(sessionId, providerName, normalizedOpts, cliInstanceId)) as WorkerProcess | undefined;
        if (!worker) rollback?.();
      } catch (error) { rollback?.(); throw error; }
      if (worker && interactionHost) {
        worker.on('native-session', nativeId => {
          this.admissions!.stage(`native:${providerName}:${nativeId}`, Boolean(executionPolicy));
        });
      }
      this.mcpServers.recordLaunch(sessionId, mcpLaunch ? mcpServers : []);
      if (worker && interactionHost) this.interactionHosts.set(sessionId, structuredClone(interactionHost));
      if (worker && executionPolicy) this.executionPolicies.set(sessionId, structuredClone(executionPolicy));
      if (worker && browserIntegration !== undefined) this.browserIntegrations.set(sessionId, browserIntegration);
      return worker ? new CliExecutionHandle(worker, () => this.pool.kill(sessionId)) : undefined;
    }

    this.mcpServers.recordLaunch(sessionId, []);
    if (target.backend === 'agent') {
      if (!this.agentBackend) {
        throw new Error(`Agent backend is not initialized for '${providerName}'`);
      }
      return this.agentBackend.spawn(sessionId, target);
    }

    return this.apiBackend?.spawn(sessionId, target);
  }

  /** SPEC-035 report for a session, or `undefined` when it has no servers. */
  mcpServerReport(sessionId: string): SessionMcpDeliveryReport | undefined {
    if (this.mcpServers.get(sessionId).length === 0) return undefined;
    const session = this.getSessionBinding?.(sessionId);
    let supported = false;
    if (session) {
      try {
        const target = resolveProviderTarget(
          this.config,
          session.providerName,
          session.providerBackend && session.providerInstanceId
            ? `${session.providerBackend}/${session.providerInstanceId}`
            : session.providerInstanceId,
        );
        supported = this.supportsSessionMcpServers(
          target,
          session.providerName,
          session.providerInstanceId ? target.instanceId : undefined,
        );
      } catch {
        supported = false;
      }
    }
    const report = this.mcpServers.report(sessionId, supported);
    const connections = report?.status === 'delivered'
      ? this.pool.getSessionMcpConnections?.(sessionId)
      : undefined;
    if (!report || !connections) return report;
    return {
      ...report,
      servers: report.servers.map((server) => ({
        ...server,
        connection: toSessionMcpConnection(connections.get(server.name)),
      })),
    };
  }

  private supportsSessionMcpServers(
    target: ReturnType<typeof resolveProviderTarget>,
    providerName: string,
    cliInstanceId: string | undefined,
  ): boolean {
    // Provider reads report the same gate as `continuity.sessionMcpServers`.
    return target.backend === 'cli'
      && targetSupportsSessionMcpServers(target, this.pool.getCapabilities(providerName, cliInstanceId));
  }

  beginRun(
    session: SessionInfo,
    turn: TurnInput,
    options: {
      guardrail?: RuntimeGuardrailResult;
      workspaceObservation?: 'local_tools' | 'unsupported' | 'unmapped';
    } = {},
  ): RuntimeRunInspection {
    bindManagedNativeIdentity(this.config.sessionBaseDir, session, session.providerSessionId);
    if (hasManagedPluginExposure(this.config.sessionBaseDir, session.id)
      && !this.pool.get(session.id)?.managedPluginLifetime) {
      throw new RuntimeSkillError('Plugin skills require a freshly managed native CLI session. Start a new conversation.', 'managed_plugin_conflict');
    }
    assertRetainedSkillContent({
      policy: getRuntimeSkillContentPolicy(), hydration: session.hydration, skills: session.skills,
      cwd: session.cwd, sessionBaseDir: this.config.sessionBaseDir, sessionId: session.id,
    });
    const workspaceTarget = resolveProviderTarget(this.config, session.providerName,
      session.providerBackend && session.providerInstanceId
        ? `${session.providerBackend}/${session.providerInstanceId}` : session.providerInstanceId);
    this.replacements.delete(session.id);
    const tracked = this.ensureTrackedState(session.id);
    const wake = extractWakeReason(turn.context || session.context);
    const startedAt = new Date().toISOString();
    const run: RuntimeRunInspection = {
      id: randomUUID(),
      status: 'running',
      startedAt,
      wake,
      inputPreview: summarizeInput(turn.message),
      ...(options.guardrail ? { guardrail: options.guardrail } : {}),
    };

    this.resetObservedStreamState(session.id);
    tracked.state = 'running';
    tracked.wake = wake;
    tracked.currentRun = run;
    this.beginWorkspaceExecution(session, run.id, workspaceTarget, options.workspaceObservation);

    const target = describeRunTarget(session);
    this.runLogTargets.set(session.id, { target, startedAtMs: Date.now() });
    console.log(formatRunLogLine({ outcome: 'started', sessionId: session.id, runId: run.id, target }));
    return cloneRun(run);
  }

  recordRejectedRun(
    session: SessionInfo,
    turn: TurnInput,
    guardrail: RuntimeGuardrailResult,
  ): RuntimeRunInspection {
    const tracked = this.ensureTrackedState(session.id);
    const wake = extractWakeReason(turn.context || session.context);
    const now = new Date().toISOString();
    const status: RuntimeRunStatus = guardrail.outcome === 'cooldown' ? 'cooldown' : 'blocked';
    const progress = guardrailToProgressSnapshot(guardrail, now);
    const run: RuntimeRunInspection = {
      id: randomUUID(),
      status,
      startedAt: now,
      endedAt: now,
      wake,
      inputPreview: summarizeInput(turn.message),
      resultSummary: guardrail.reason,
      guardrail,
      ...(progress ? { progress } : {}),
    };

    this.clearObservedStreamState(session.id);
    tracked.state = this.isAttached(session.id) ? 'idle' : 'closed';
    tracked.wake = wake;
    tracked.progress = progress;
    tracked.currentRun = undefined;
    tracked.lastRun = run;
    console.warn(formatRunLogLine({
      outcome: status,
      sessionId: session.id,
      runId: run.id,
      target: describeRunTarget(session),
      error: guardrail.reason,
    }));
    this.pushRecentEvent(tracked, {
      observedAt: now,
      eventType: 'progress',
      text: guardrail.reason,
      kind: 'guardrail',
      status: guardrail.action === 'cooldown'
        ? 'cooldown'
        : guardrail.action === 'block'
          ? 'blocked'
          : 'warned',
    });
    return cloneRun(run);
  }

  observeEvent(sessionId: string, event: StreamEvent, execution?: WorkspaceActivityExecution): void {
    if (execution && !this.isWorkspaceExecutionCurrent(execution)) return;
    // This event is emitted only by the Runtime-owned store, never accepted from providers.
    if (event.type === 'workspace_activity') return;
    const tracked = this.ensureTrackedState(sessionId);
    if (event.type === 'result' || event.type === 'error') {
      this.endWorkspaceExecution(sessionId,
        tracked.state === 'canceling' || tracked.state === 'closing' ? 'cancelled' : 'unknown');
    }
    const observedAt = new Date().toISOString();
    this.recordObservedStreamEvent(sessionId, event, observedAt);
    const progress = eventToProgressSnapshot(event, observedAt);
    if (progress) {
      tracked.progress = progress;
      if (tracked.currentRun) {
        tracked.currentRun.progress = progress;
      }
    }

    const excerpt = eventToExcerpt(event, observedAt);
    if (excerpt) {
      this.pushRecentEvent(tracked, excerpt);
    }

    const currentRun = tracked.currentRun;
    if (!currentRun) {
      return;
    }

    currentRun.providerSessionId = event.providerSessionId || event.sessionId || currentRun.providerSessionId;
    if (event.summary) {
      currentRun.resultSummary = event.summary;
    }
    if (event.artifacts) {
      currentRun.artifacts = cloneArtifacts(event.artifacts);
    }
    if (event.services) {
      currentRun.services = cloneServices(event.services);
    }

    const metadata = asRecord(event.metadata);
    const incident = asRuntimeIncident(metadata?.incident);
    if (incident) {
      currentRun.incident = incident;
    }
    const guardrail = asRuntimeGuardrail(metadata?.guardrail);
    if (guardrail) {
      currentRun.guardrail = guardrail;
    }

    const usage = extractRuntimeUsageSignal(event);
    if (usage) {
      currentRun.usage = usage;
    }

    if ('reportedModels' in event && event.reportedModels?.length) {
      currentRun.reportedModels = mergeReportedModels(currentRun.reportedModels, event.reportedModels);
    }

    if (event.type === 'result') {
      this.finalizeCurrentRun(sessionId, tracked, 'succeeded', observedAt, {
        resultSummary: event.summary,
      });
      return;
    }

    if (event.type === 'error') {
      this.finalizeCurrentRun(
        sessionId,
        tracked,
        tracked.state === 'canceling' || tracked.state === 'closing' || looksLikeAbort(event.text)
          ? 'canceled'
          : 'failed',
        observedAt,
        {
          error: event.text,
          ...(event.code ? { errorCode: event.code } : {}),
        },
      );
    }
  }

  getTrackedState(sessionId: string): RuntimeTrackedSessionStateSnapshot | undefined {
    const tracked = this.sessionStates.get(sessionId);
    const workspaceActivity = this.workspaceActivity.get(sessionId);
    return tracked ? { ...cloneTrackedState(tracked), ...(workspaceActivity ? { workspaceActivity } : {}) } : undefined;
  }

  subscribeObservedStream(
    sessionId: string,
    listener: RuntimeObservedStreamListener,
  ): () => void {
    const state = this.ensureObservedStreamState(sessionId);
    state.listeners.add(listener);
    return () => {
      state.listeners.delete(listener);
    };
  }

  getObservedStreamReplay(
    sessionId: string,
  ): RuntimeObservedStreamEventEntry[] {
    const state = this.observedStreamStates.get(sessionId);
    if (!state || state.entries.length === 0) {
      return [];
    }

    const tracked = this.sessionStates.get(sessionId);
    if (tracked?.currentRun || !state.terminal) {
      return state.entries.map(cloneObservedStreamEntry);
    }

    return [];
  }

  async cancel(session: SessionInfo): Promise<{ attached: boolean }> {
    this.replacements.delete(session.id);
    this.endWorkspaceExecution(session.id, 'cancelled');
    const tracked = this.ensureTrackedState(session.id);
    tracked.state = 'canceling';

    const override = this.getOverride(session.id);
    if (override) {
      await this.cancelExecutionHandle(override, 'cancel');
      this.detachExecutionHandle(session.id, override);
      tracked.state = this.isAttached(session.id) ? 'idle' : 'closed';
      return {
        attached: this.isAttached(session.id),
      };
    }

    try {
      switch (session.providerBackend) {
        case 'agent':
          await this.agentBackend?.cancel(session.id, 'cancel');
          break;
        case 'api':
        case 'local':
          await this.apiBackend?.cancel(session.id, 'cancel');
          break;
        case 'cli':
        default:
          this.pool.cancel(session.id);
          break;
      }
    } catch {
      await this.close(session, 'close');
      return {
        attached: this.isAttached(session.id),
      };
    }

    return {
      attached: this.isAttached(session.id),
    };
  }

  async close(
    session: SessionInfo,
    reason: 'close' | 'delete' | 'reset' | 'shutdown' = 'close',
  ): Promise<void> {
    this.replacements.delete(session.id);
    this.endWorkspaceExecution(session.id, 'unknown', true);
    const tracked = this.ensureTrackedState(session.id);
    tracked.state = 'closing';

    const override = this.getOverride(session.id);
    if (override) {
      await this.closeExecutionHandle(override, reason);
      this.detachExecutionHandle(session.id, override);
    }

    switch (session.providerBackend) {
      case 'agent':
        await this.agentBackend?.close(
          session.id,
          reason,
          reason === 'delete'
            && session.providerInstanceId
            && !this.agentBackend?.get(session.id)
            ? resolveProviderTarget(
                this.config,
                session.providerName,
                `agent/${session.providerInstanceId}`,
              )
            : undefined,
        );
        break;
      case 'api':
      case 'local':
        await this.apiBackend?.close(session.id, reason);
        break;
      case 'cli':
      default:
        // Until the CLI has exited, Windows keeps its working folder in use: a delete right after
        // this close (or a close and then a delete) must find the sandbox free to remove.
        await this.pool.kill(session.id);
        break;
    }

    if (!this.isAttached(session.id)) {
      tracked.state = 'closed';
    }
  }

  /** Whether a process the session's CLI worker started is still running, active or not. */
  isProcessRunning(sessionId: string): boolean {
    return this.pool.get(sessionId)?.processRunning === true;
  }

  /**
   * Settles once the processes of the session's CLI worker have stopped (true), or after at most
   * 6 seconds (false). It stops nothing itself; `close` does.
   */
  waitForProcessStop(sessionId: string): Promise<boolean> {
    return this.pool.waitForStopped(sessionId);
  }

  markClosed(sessionId: string): void {
    this.endWorkspaceExecution(sessionId, 'unknown', true);
    this.detachExecutionHandle(sessionId);
    const tracked = this.ensureTrackedState(sessionId);
    this.clearObservedStreamState(sessionId);
    tracked.state = 'closed';
  }

  recordMaintenanceRequest(
    request: RuntimeSessionMaintenanceRequest,
  ): RuntimeSessionMaintenanceRequest {
    const tracked = this.ensureTrackedState(request.sessionId);
    const sanitizedRequest = cloneMaintenanceRequest(request);
    tracked.maintenance.lastRequest = sanitizedRequest;
    tracked.maintenance.requestHistory = appendMaintenanceHistory(
      tracked.maintenance.requestHistory,
      sanitizedRequest,
      cloneMaintenanceRequest,
    );
    this.pushMaintenanceMarker(tracked, {
      code: `${request.action}_requested`,
      observedAt: request.requestedAt,
      status: 'observed',
      details: {
        isolationMode: request.isolationMode,
        ...(request.worktreeDisposition
          ? { worktreeDisposition: request.worktreeDisposition }
          : {}),
        ...(sanitizedRequest.reason ? { reason: sanitizedRequest.reason } : {}),
        ...(sanitizedRequest.reasonTruncated ? { reasonTruncated: true } : {}),
        hookPayloadKinds: request.hookPayloads.map((payload) => payload.kind),
      },
    });
    return cloneMaintenanceRequest(sanitizedRequest);
  }

  recordMaintenanceFollowThrough(
    followThrough: RuntimeSessionMaintenanceFollowThrough,
  ): RuntimeSessionMaintenanceFollowThrough {
    const tracked = this.ensureTrackedState(followThrough.sessionId);
    const sanitizedFollowThrough = cloneMaintenanceFollowThrough(followThrough);
    tracked.maintenance.lastFollowThrough = sanitizedFollowThrough;
    tracked.maintenance.followThroughHistory = appendMaintenanceHistory(
      tracked.maintenance.followThroughHistory,
      sanitizedFollowThrough,
      cloneMaintenanceFollowThrough,
    );
    this.pushMaintenanceMarker(tracked, {
      code: `${followThrough.action}_follow_through_${followThrough.outcome}`,
      observedAt: followThrough.observedAt,
      status: followThrough.outcome === 'completed' ? 'completed' : 'observed',
      details: {
        phase: followThrough.phase,
        ...(sanitizedFollowThrough.reason ? { reason: sanitizedFollowThrough.reason } : {}),
        ...(sanitizedFollowThrough.reasonTruncated ? { reasonTruncated: true } : {}),
        hookPayloadKinds: sanitizedFollowThrough.hookPayloads.map((payload) => payload.kind),
      },
    });
    return cloneMaintenanceFollowThrough(sanitizedFollowThrough);
  }

  clearProviderState(sessionId: string): void {
    this.endWorkspaceExecution(sessionId, 'unknown', true);
    const tracked = this.ensureTrackedState(sessionId);
    tracked.state = this.isAttached(sessionId) ? 'idle' : 'closed';
  }

  recordLifecycle(
    sessionId: string,
    input: {
      action: RuntimeSessionLifecycleAction;
      boundary: RuntimeSessionLifecycleContract['boundary'];
      status: RuntimeSessionLifecycleContract['status'];
      observedAt?: string;
      reasonCodes?: string[];
      cleanup?: RuntimeSessionLifecycleCleanupSummary;
      clearExecutionState?: boolean;
    },
  ): RuntimeSessionLifecycleContract {
    const tracked = this.ensureTrackedState(sessionId);
    const observedAt = input.observedAt || new Date().toISOString();

    if (tracked.currentRun) {
      this.finalizeCurrentRun(sessionId, tracked, 'canceled', observedAt, {
        resultSummary: buildLifecycleRunSummary(input.action),
      });
    }

    if (input.clearExecutionState) {
      tracked.currentRun = undefined;
      tracked.lastRun = undefined;
      tracked.progress = undefined;
      tracked.recentEvents = [];
      tracked.wake = null;
      tracked.state = this.isAttached(sessionId) ? 'idle' : 'closed';
      this.clearObservedStreamState(sessionId);
    }

    const lifecycle: RuntimeSessionLifecycleContract = {
      action: input.action,
      boundary: input.boundary,
      status: input.status,
      observedAt,
      reasonCodes: [...(input.reasonCodes || [])],
      cleanup: {
        ...(input.cleanup || {}),
        ...(input.clearExecutionState ? { runStateCleared: true } : {}),
      },
    };

    tracked.maintenance.lastLifecycle = lifecycle;
    if (input.action === 'reset' && input.status === 'completed') {
      tracked.maintenance.lastResetAt = observedAt;
    }

    this.pushMaintenanceMarker(tracked, {
      code: `${input.action}_${input.status}`,
      observedAt,
      status: input.status === 'completed' ? 'completed' : 'observed',
      details: {
        boundary: input.boundary,
        reasonCodes: lifecycle.reasonCodes,
      },
    });

    return cloneLifecycle(lifecycle);
  }

  recordCompaction(
    sessionId: string,
    record: RuntimeSessionCompactionRecord,
  ): RuntimeSessionCompactionRecord {
    const tracked = this.ensureTrackedState(sessionId);
    tracked.maintenance.lastCompaction = cloneCompactionRecord(record);
    this.pushMaintenanceMarker(tracked, {
      code: 'compact_completed',
      observedAt: record.compactedAt,
      status: 'completed',
      details: {
        transcriptPath: record.transcriptPath,
        compactedEntryCount: record.compactedEntryCount,
        retainedEntryCount: record.retainedEntryCount,
        repairedLineCount: record.repairedLineCount,
        aggressivePassCount: record.aggressivePassCount,
        ...(record.archivePath ? { archivePath: record.archivePath } : {}),
      },
    });
    return cloneCompactionRecord(record);
  }

  clearWorkspaceActivity(sessionId: string): void {
    this.endWorkspaceExecution(sessionId, 'unknown', true);
    this.workspaceActivity.delete(sessionId);
  }

  dropSession(sessionId: string): void {
    this.interactionHosts.delete(sessionId);
    this.executionPolicies.delete(sessionId);
    this.browserIntegrations.delete(sessionId);
    this.replacements.delete(sessionId);
    this.clearWorkspaceActivity(sessionId);
    this.handleOverrides.delete(sessionId);
    this.observedStreamStates.delete(sessionId);
    this.sessionStates.delete(sessionId);
  }

  getCapabilities(
    providerName: string,
    providerInstanceId?: string,
    providerBackend?: BackendKind,
  ): ProviderCapabilities {
    const target = resolveProviderTarget(
      this.config,
      providerName,
      providerBackend && providerInstanceId
        ? `${providerBackend}/${providerInstanceId}`
        : providerInstanceId,
    );

    if (target.backend === 'cli') {
      return this.pool.getCapabilities(providerName, target.instanceId);
    }

    if (target.backend === 'agent') {
      if (!this.agentBackend) {
        throw new Error(`Agent backend is not initialized for '${providerName}'`);
      }
      return this.agentBackend.getCapabilities();
    }

    if (!this.apiBackend) {
      throw new Error(`API backend is not initialized for '${providerName}'`);
    }

    return this.apiBackend.getCapabilities();
  }

  isAttached(sessionId: string): boolean {
    const override = this.getOverride(sessionId);
    if (override) {
      return true;
    }

    if (this.agentBackend?.isAttached(sessionId)) {
      return true;
    }
    if (this.apiBackend?.isAttached(sessionId)) {
      return true;
    }
    if (typeof this.pool.isAttached === 'function') {
      return this.pool.isAttached(sessionId);
    }
    const worker = this.pool.get(sessionId) as PoolExecutionLike | undefined;
    return worker?.alive === true;
  }

  /** Replace only after every process owned by the old CLI generation has stopped. */
  async replace(
    sessionId: string, providerName: string, opts: ProviderSpawnOptions,
    providerInstanceId?: string, providerBackend?: BackendKind, signal?: AbortSignal,
  ): Promise<ExecutionHandle | undefined> {
    if (this.getSessionBinding?.(sessionId)?.providerSessionPersistence === 'ephemeral') {
      throw new ProviderSessionNotResumableError();
    }
    const worker = this.pool.get(sessionId);
    this.kill(sessionId);
    const ticket = Symbol();
    this.replacements.set(sessionId, ticket);
    let spawning = false;
    try {
      if (signal?.aborted) throw new RuntimeSessionReplacementError('session_replacement_cancelled');
      if (worker?.processRunning) await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timer);
          worker.removeListener('process-stopped', stopped);
          signal?.removeEventListener('abort', aborted);
        };
        const stopped = () => { if (!worker.processRunning) { cleanup(); resolve(); } };
        const aborted = () => { cleanup(); reject(new RuntimeSessionReplacementError('session_replacement_cancelled')); };
        const timer = setTimeout(() => { cleanup(); reject(new RuntimeSessionReplacementError('worker_stop_unconfirmed')); }, 10000);
        timer.unref?.();
        worker.on('process-stopped', stopped);
        signal?.addEventListener('abort', aborted, { once: true });
        stopped();
      });
      if (signal?.aborted || this.replacements.get(sessionId) !== ticket
        || (this.getSessionBinding && !this.getSessionBinding(sessionId))) {
        throw new RuntimeSessionReplacementError('session_replacement_cancelled');
      }
      spawning = true;
      return this.spawn(sessionId, providerName, opts, providerInstanceId, providerBackend);
    } catch (error) {
      if (!spawning && this.replacements.get(sessionId) !== ticket) {
        throw new RuntimeSessionReplacementError('session_replacement_cancelled');
      }
      throw error;
    } finally {
      if (this.replacements.get(sessionId) === ticket) this.replacements.delete(sessionId);
    }
  }

  kill(sessionId: string): void {
    this.replacements.delete(sessionId);
    const override = this.getOverride(sessionId);
    if (override) {
      override.kill();
      this.detachExecutionHandle(sessionId, override);
    }
    this.agentBackend?.kill(sessionId);
    this.apiBackend?.kill(sessionId);
    this.pool.kill(sessionId);
    this.clearObservedStreamState(sessionId);
    this.markClosed(sessionId);
  }

  killAll(): void {
    this.replacements.clear();
    for (const [sessionId, handle] of this.handleOverrides.entries()) {
      handle.kill();
      this.handleOverrides.delete(sessionId);
    }
    this.agentBackend?.killAll();
    this.apiBackend?.killAll();
    this.pool.killAll();
    this.observedStreamStates.clear();
    for (const sessionId of this.sessionStates.keys()) {
      this.markClosed(sessionId);
    }
  }

  status() {
    const cliStatus = this.pool.status();
    const apiStatus = this.apiBackend?.status();
    const agentStatus = this.agentBackend?.status();

    if (!apiStatus && !agentStatus) {
      return cliStatus;
    }

    const providers = { ...cliStatus.providers };
    for (const backendStatus of [apiStatus, agentStatus]) {
      if (!backendStatus) continue;
      for (const [providerName, count] of Object.entries(backendStatus.providers)) {
        providers[providerName] = (providers[providerName] ?? 0) + count;
      }
    }

    return {
      ...cliStatus,
      active: cliStatus.active + (apiStatus?.active ?? 0) + (agentStatus?.active ?? 0),
      busy: cliStatus.busy + (apiStatus?.busy ?? 0) + (agentStatus?.busy ?? 0),
      idle: cliStatus.idle + (apiStatus?.idle ?? 0) + (agentStatus?.idle ?? 0),
      providers,
      backends: {
        cli: cliStatus,
        ...(apiStatus ? { api: apiStatus } : {}),
        ...(agentStatus ? { agent: agentStatus } : {}),
      },
    };
  }

  private ensureTrackedState(sessionId: string): RuntimeTrackedSessionStateSnapshot {
    let tracked = this.sessionStates.get(sessionId);
    if (!tracked) {
      tracked = {
        state: 'idle',
        wake: null,
        maintenance: {
          markers: [],
        },
        recentEvents: [],
      };
      this.sessionStates.set(sessionId, tracked);
    }
    return tracked;
  }

  private ensureObservedStreamState(sessionId: string): RuntimeObservedStreamState {
    let state = this.observedStreamStates.get(sessionId);
    if (!state) {
      state = {
        nextSeq: 1,
        entries: [],
        listeners: new Set(),
        updatedAt: null,
        terminal: false,
      };
      this.observedStreamStates.set(sessionId, state);
    }
    return state;
  }

  private resetObservedStreamState(sessionId: string): void {
    const state = this.ensureObservedStreamState(sessionId);
    state.entries = [];
    state.updatedAt = null;
    state.terminal = false;
  }

  private clearObservedStreamState(sessionId: string): void {
    const state = this.observedStreamStates.get(sessionId);
    if (!state) {
      return;
    }
    state.entries = [];
    state.updatedAt = null;
    state.terminal = false;
  }

  private recordObservedStreamEvent(
    sessionId: string,
    event: StreamEvent,
    observedAt: string,
  ): void {
    const state = this.ensureObservedStreamState(sessionId);
    const entry = {
      seq: state.nextSeq,
      event: cloneStreamEvent(event),
    } satisfies RuntimeObservedStreamEventEntry;
    state.nextSeq += 1;
    state.entries.push(entry);
    if (state.entries.length > MAX_STREAM_REPLAY_EVENTS) {
      state.entries.splice(0, state.entries.length - MAX_STREAM_REPLAY_EVENTS);
    }
    state.updatedAt = observedAt;
    state.terminal = event.type === 'result' || event.type === 'error';

    for (const listener of state.listeners) {
      listener(cloneObservedStreamEntry(entry));
    }
  }

  private finalizeCurrentRun(
    sessionId: string,
    tracked: RuntimeTrackedSessionStateSnapshot,
    status: RuntimeRunStatus,
    endedAt: string,
    patch: {
      resultSummary?: string;
      error?: string;
      errorCode?: RuntimeStreamErrorCode;
    } = {},
  ): void {
    if (!tracked.currentRun) {
      return;
    }

    tracked.currentRun = {
      ...tracked.currentRun,
      status,
      endedAt,
      ...(patch.resultSummary !== undefined ? { resultSummary: patch.resultSummary } : {}),
      ...(patch.error !== undefined ? { error: patch.error } : {}),
      ...(patch.errorCode !== undefined ? { errorCode: patch.errorCode } : {}),
    };
    tracked.lastRun = cloneRun(tracked.currentRun);
    this.logRunEnd(sessionId, tracked.currentRun);
    tracked.currentRun = undefined;
    tracked.state = this.isAttached(sessionId) ? 'idle' : 'closed';
  }

  private logRunEnd(sessionId: string, run: RuntimeRunInspection): void {
    const logTarget = this.runLogTargets.get(sessionId);
    this.runLogTargets.delete(sessionId);
    const session = this.getSessionBinding?.(sessionId);
    const line = formatRunLogLine({
      // A finalized run is never still running.
      outcome: run.status as RuntimeRunLogOutcome,
      sessionId,
      runId: run.id,
      target: logTarget?.target ?? (session ? describeRunTarget(session) : 'provider=(unknown)'),
      ...(logTarget ? { durationMs: Date.now() - logTarget.startedAtMs } : {}),
      ...(run.status !== 'succeeded' && (run.error || run.resultSummary)
        ? { error: run.error ?? run.resultSummary }
        : {}),
      reportedModels: run.reportedModels ?? null,
    });
    // A provider serving another model than requested is worth a warning even
    // when the turn itself succeeded.
    if (run.status === 'succeeded' && !hasReportedModelMismatch(run.reportedModels)) console.log(line);
    else console.warn(line);
  }

  private pushRecentEvent(
    tracked: RuntimeTrackedSessionStateSnapshot,
    excerpt: RuntimeEventExcerpt,
  ): void {
    tracked.recentEvents.push(excerpt);
    if (tracked.recentEvents.length > MAX_RECENT_EVENTS) {
      tracked.recentEvents.splice(0, tracked.recentEvents.length - MAX_RECENT_EVENTS);
    }
  }

  private pushMaintenanceMarker(
    tracked: RuntimeTrackedSessionStateSnapshot,
    marker: RuntimeSessionMaintenanceMarker,
  ): void {
    tracked.maintenance.markers.push(marker);
    if (tracked.maintenance.markers.length > MAX_MAINTENANCE_MARKERS) {
      tracked.maintenance.markers.splice(
        0,
        tracked.maintenance.markers.length - MAX_MAINTENANCE_MARKERS,
      );
    }
  }

  private getOverride(
    sessionId: string,
  ): ExecutionHandle | undefined {
    const override = this.handleOverrides.get(sessionId);
    if (!override) {
      return undefined;
    }

    if (!override.active) {
      this.handleOverrides.delete(sessionId);
      return undefined;
    }

    return override;
  }

  private async cancelExecutionHandle(
    handle: ExecutionHandle,
    reason: 'cancel',
  ): Promise<void> {
    const candidate = handle as ExecutionHandle & {
      cancel?: (reason?: string) => Promise<void> | void;
    };
    if (typeof candidate.cancel === 'function') {
      await candidate.cancel(reason);
      return;
    }

    handle.kill();
  }

  private async closeExecutionHandle(
    handle: ExecutionHandle,
    reason: 'close' | 'delete' | 'reset' | 'shutdown',
  ): Promise<void> {
    const candidate = handle as ExecutionHandle & {
      close?: (reason?: string) => Promise<void> | void;
    };
    if (typeof candidate.close === 'function') {
      await candidate.close(reason);
      return;
    }

    handle.kill();
  }
}

function summarizeInput(message: string): string {
  const normalized = message.replace(/\s+/g, ' ').trim();
  if (normalized.length <= 180) {
    return normalized;
  }
  return `${normalized.slice(0, 177)}...`;
}

function eventToProgressSnapshot(
  event: StreamEvent,
  observedAt: string,
): RuntimeProgressSnapshot | undefined {
  const metadata = asRecord(event.metadata);
  const kind = readString(metadata?.kind);
  const status = readString(metadata?.status);

  if (
    event.type !== 'progress'
    && event.type !== 'text'
    && event.type !== 'tool_use'
    && event.type !== 'tool_result'
    && event.type !== 'result'
    && event.type !== 'error'
  ) {
    return undefined;
  }

  return {
    updatedAt: observedAt,
    eventType: event.type,
    text: event.text,
    summary: event.summary,
    toolName: event.toolName,
    toolId: event.toolId,
    isError: event.isError,
    ...(kind ? { kind: kind as RuntimeProgressSnapshot['kind'] } : {}),
    ...(status ? { status: status as RuntimeProgressSnapshot['status'] } : {}),
    ...(metadata ? { metadata: { ...metadata } } : {}),
  };
}

function eventToExcerpt(
  event: StreamEvent,
  observedAt: string,
): RuntimeEventExcerpt | undefined {
  const progress = eventToProgressSnapshot(event, observedAt);
  if (!progress) {
    return undefined;
  }

  return {
    observedAt,
    eventType: progress.eventType,
    text: progress.text,
    summary: progress.summary,
    toolName: progress.toolName,
    toolId: progress.toolId,
    isError: progress.isError,
    kind: progress.kind,
    status: progress.status,
  };
}

function guardrailToProgressSnapshot(
  guardrail: RuntimeGuardrailResult,
  observedAt: string,
): RuntimeProgressSnapshot {
  return {
    updatedAt: observedAt,
    eventType: 'progress',
    text: guardrail.reason,
    kind: 'guardrail',
    status: guardrail.action === 'cooldown'
      ? 'cooldown'
      : guardrail.action === 'block'
        ? 'blocked'
        : 'warned',
  };
}

function cloneTrackedState(
  tracked: RuntimeTrackedSessionStateSnapshot,
): RuntimeTrackedSessionStateSnapshot {
  return {
    state: tracked.state,
    wake: tracked.wake ? { ...tracked.wake, ...(tracked.wake.labels ? { labels: [...tracked.wake.labels] } : {}) } : null,
    maintenance: cloneMaintenanceState(tracked.maintenance),
    ...(tracked.currentRun ? { currentRun: cloneRun(tracked.currentRun) } : {}),
    ...(tracked.lastRun ? { lastRun: cloneRun(tracked.lastRun) } : {}),
    ...(tracked.progress ? { progress: { ...tracked.progress, ...(tracked.progress.metadata ? { metadata: { ...tracked.progress.metadata } } : {}) } } : {}),
    recentEvents: tracked.recentEvents.map((event) => ({ ...event })),
  };
}

function cloneRun(run: RuntimeRunInspection): RuntimeRunInspection {
  return {
    ...run,
    ...(run.wake ? { wake: { ...run.wake, ...(run.wake.labels ? { labels: [...run.wake.labels] } : {}) } } : {}),
    ...(run.progress ? { progress: { ...run.progress, ...(run.progress.metadata ? { metadata: { ...run.progress.metadata } } : {}) } } : {}),
    ...(run.usage ? { usage: { ...run.usage } } : {}),
    ...(run.guardrail ? { guardrail: { ...run.guardrail, ...(run.guardrail.metadata ? { metadata: { ...run.guardrail.metadata } } : {}) } } : {}),
    ...(run.incident ? { incident: { ...run.incident, ...(run.incident.metadata ? { metadata: { ...run.incident.metadata } } : {}) } } : {}),
    ...(run.artifacts ? { artifacts: cloneArtifacts(run.artifacts) } : {}),
    ...(run.services ? { services: cloneServices(run.services) } : {}),
    ...(run.reportedModels ? { reportedModels: run.reportedModels.map((entry) => ({ ...entry })) } : {}),
  };
}

function cloneArtifacts(
  artifacts: SessionInfo['artifacts'],
): SessionInfo['artifacts'] {
  return artifacts?.map((artifact) => ({
    ...artifact,
    ...(artifact.metadata ? { metadata: { ...artifact.metadata } } : {}),
  }));
}

function cloneServices(
  services: AgentRuntimeService[] | undefined,
): AgentRuntimeService[] | undefined {
  return services?.map((service) => ({
    ...service,
    ...(service.metadata ? { metadata: { ...service.metadata } } : {}),
  }));
}

function cloneMaintenanceState(
  maintenance: RuntimeTrackedSessionMaintenanceState,
): RuntimeTrackedSessionMaintenanceState {
  return {
    ...(maintenance.lastRequest ? { lastRequest: cloneMaintenanceRequest(maintenance.lastRequest) } : {}),
    ...(maintenance.lastFollowThrough
      ? { lastFollowThrough: cloneMaintenanceFollowThrough(maintenance.lastFollowThrough) }
      : {}),
    ...(maintenance.requestHistory
      ? { requestHistory: maintenance.requestHistory.map(cloneMaintenanceRequest) }
      : {}),
    ...(maintenance.followThroughHistory
      ? { followThroughHistory: maintenance.followThroughHistory.map(cloneMaintenanceFollowThrough) }
      : {}),
    ...(maintenance.lastResetAt ? { lastResetAt: maintenance.lastResetAt } : {}),
    ...(maintenance.lastLifecycle ? { lastLifecycle: cloneLifecycle(maintenance.lastLifecycle) } : {}),
    ...(maintenance.lastCompaction
      ? { lastCompaction: cloneCompactionRecord(maintenance.lastCompaction) }
      : {}),
    markers: maintenance.markers.map((marker) => ({
      ...marker,
      ...(marker.details ? { details: { ...marker.details } } : {}),
    })),
  };
}

function cloneCompactionRecord(
  record: RuntimeSessionCompactionRecord,
): RuntimeSessionCompactionRecord {
  return {
    ...record,
    ...(record.archivePath ? { archivePath: record.archivePath } : {}),
  };
}

function cloneLifecycle(
  lifecycle: RuntimeSessionLifecycleContract,
): RuntimeSessionLifecycleContract {
  return {
    ...lifecycle,
    reasonCodes: [...lifecycle.reasonCodes],
    cleanup: { ...lifecycle.cleanup },
  };
}

function cloneObservedStreamEntry(
  entry: RuntimeObservedStreamEventEntry,
): RuntimeObservedStreamEventEntry {
  return {
    seq: entry.seq,
    event: cloneStreamEvent(entry.event),
  };
}

function cloneStreamEvent(
  event: StreamEvent,
): StreamEvent {
  return structuredClone(event);
}

function buildLifecycleRunSummary(action: RuntimeSessionLifecycleAction): string {
  switch (action) {
    case 'reset':
      return 'Session reset cleared the current execution boundary.';
    case 'delete':
      return 'Session delete terminated the current execution boundary.';
    case 'close':
    default:
      return 'Session close terminated the current execution boundary.';
  }
}

function appendMaintenanceHistory<T>(
  history: T[] | undefined,
  value: T,
  clone: (entry: T) => T,
): T[] {
  const next = [...(history?.map(clone) ?? []), clone(value)];
  if (next.length <= MAX_MAINTENANCE_HISTORY_ENTRIES) {
    return next;
  }
  return next.slice(next.length - MAX_MAINTENANCE_HISTORY_ENTRIES);
}

function extractRuntimeUsageSignal(
  event: StreamEvent,
): RuntimeUsageSignal | undefined {
  const metadata = asRecord(event.metadata);
  const runtimeUsage = asRecord(metadata?.runtimeUsage);
  const inputTokens = event.usage?.inputTokens;
  const outputTokens = event.usage?.outputTokens;
  const totalTokens = readNumber(runtimeUsage?.totalTokens)
    ?? event.usage?.totalTokens
    ?? (
      typeof inputTokens === 'number' || typeof outputTokens === 'number'
        ? (inputTokens ?? 0) + (outputTokens ?? 0)
        : undefined
    );
  const estimatedCost = readNumber(runtimeUsage?.estimatedCost) ?? event.usage?.estimatedCost;
  const latencyMs = readNumber(runtimeUsage?.latencyMs) ?? event.usage?.latencyMs;
  const currency = readString(runtimeUsage?.currency) ?? event.usage?.currency;
  const sourceConfidence = readString(runtimeUsage?.sourceConfidence) ?? event.usage?.sourceConfidence;

  if (
    totalTokens === undefined
    && estimatedCost === undefined
    && latencyMs === undefined
    && currency === undefined
    && sourceConfidence === undefined
  ) {
    return undefined;
  }

  return {
    totalTokens,
    estimatedCost,
    latencyMs,
    currency,
    sourceConfidence: sourceConfidence as RuntimeUsageSignal['sourceConfidence'],
  };
}

function looksLikeAbort(text: string | undefined): boolean {
  if (!text) {
    return false;
  }

  return /abort|aborted|cancel|cancelled|canceled|signal/i.test(text);
}

function asRuntimeIncident(value: unknown): RuntimeRateLimitIncident | undefined {
  const record = asRecord(value);
  if (!record) {
    return undefined;
  }

  const id = readString(record.id);
  const provider = readString(record.provider);
  const instance = readString(record.instance);
  const backend = readString(record.backend);
  const classification = readString(record.classification);
  const scope = readString(record.scope);
  const observedAt = readString(record.observedAt);
  if (!id || !provider || !instance || !backend || !classification || !scope || !observedAt) {
    return undefined;
  }

  return {
    id,
    provider,
    instance,
    backend: backend as RuntimeRateLimitIncident['backend'],
    classification: classification as RuntimeRateLimitIncident['classification'],
    scope: scope as RuntimeRateLimitIncident['scope'],
    observedAt,
    ...(readString(record.sessionId) ? { sessionId: readString(record.sessionId) } : {}),
    ...(readString(record.providerSessionId) ? { providerSessionId: readString(record.providerSessionId) } : {}),
    ...(readString(record.workspaceKey) ? { workspaceKey: readString(record.workspaceKey) } : {}),
    ...(readNumber(record.retryAfterMs) !== undefined ? { retryAfterMs: readNumber(record.retryAfterMs) } : {}),
    ...(readString(record.retryAt) ? { retryAt: readString(record.retryAt) } : {}),
    ...(readString(record.evidenceSummary) ? { evidenceSummary: readString(record.evidenceSummary) } : {}),
    ...(asRecord(record.metadata) ? { metadata: { ...asRecord(record.metadata)! } } : {}),
  };
}

function asRuntimeGuardrail(value: unknown): RuntimeGuardrailResult | undefined {
  const record = asRecord(value);
  if (!record) {
    return undefined;
  }

  const outcome = readString(record.outcome);
  const scope = readString(record.scope);
  const metric = readString(record.metric);
  const action = readString(record.action);
  const observedAt = readString(record.observedAt);
  const reason = readString(record.reason);
  if (!outcome || !scope || !metric || !action || !observedAt || !reason) {
    return undefined;
  }

  return {
    outcome: outcome as RuntimeGuardrailResult['outcome'],
    scope: scope as RuntimeGuardrailResult['scope'],
    metric: metric as RuntimeGuardrailResult['metric'],
    action: action as RuntimeGuardrailResult['action'],
    observedAt,
    reason,
    ...(readString(record.provider) ? { provider: readString(record.provider) } : {}),
    ...(readString(record.instance) ? { instance: readString(record.instance) } : {}),
    ...(readString(record.backend) ? { backend: readString(record.backend) as RuntimeGuardrailResult['backend'] } : {}),
    ...(readString(record.sessionId) ? { sessionId: readString(record.sessionId) } : {}),
    ...(readString(record.workspaceKey) ? { workspaceKey: readString(record.workspaceKey) } : {}),
    ...(readNumber(record.threshold) !== undefined ? { threshold: readNumber(record.threshold) } : {}),
    ...(readNumber(record.currentValue) !== undefined ? { currentValue: readNumber(record.currentValue) } : {}),
    ...(readString(record.cooldownUntil) ? { cooldownUntil: readString(record.cooldownUntil) } : {}),
    ...(readString(record.incidentId) ? { incidentId: readString(record.incidentId) } : {}),
    ...(asRecord(record.metadata) ? { metadata: { ...asRecord(record.metadata)! } } : {}),
  };
}
