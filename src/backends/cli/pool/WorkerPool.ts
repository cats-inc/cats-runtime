import { randomUUID } from 'node:crypto';
import { providerSessionSpawnOptions } from '../../../core/runtime/providerSessionPersistence.js';
import { hasManagedPluginExposure, recordManagedPluginRun, finishManagedPluginRun } from '../../../core/skills/managedPlugins.js';
import {
  resolveProviderInstance,
  type CliRuntimeConfig,
} from '../config.js';
import { AuggieSessionService } from '../auggie/AuggieSessionService.js';
import { KiloNativeSessionService } from '../kilo/KiloNativeSessionService.js';
import { GooseNativeSessionService } from '../goose/GooseNativeSessionService.js';
import { OpencodeNativeSessionService } from '../opencode/OpencodeNativeSessionService.js';
import {
  KNOWN_PROVIDERS,
  type Provider,
  type ProviderCapabilities,
  type ProviderName,
  type ProviderSpawnOptions,
} from '../providers/types.js';
import type { CompatibilityProfileSelection } from '../../../core/compatibility/types.js';
import type { ProviderCompatibilityService } from '../../../core/compatibility/ProviderCompatibilityService.js';
import { AuggieProvider } from '../providers/auggie.js';
import { AntigravityProvider } from '../providers/antigravity.js';
import { GrokProvider } from '../providers/grok.js';
import { ClineProvider } from '../providers/cline.js';
import { DevinProvider } from '../providers/devin.js';
import { MuseProvider } from '../providers/muse.js';
import { MuseMspProvider } from '../providers/museMsp.js';
import { HostedAcpProvider } from '../providers/hostedAcp.js';
import { StandingGrants } from '../../../core/interactions/standingGrants.js';
import type { StandingGrant } from '../../../core/interactions/types.js';
import { ClaudeProvider } from '../providers/claude.js';
import { CodexProvider } from '../providers/codex.js';
import { CopilotProvider } from '../providers/copilot.js';
import { CursorProvider } from '../providers/cursor.js';
import { KiroProvider } from '../providers/kiro.js';
import { KiloProvider } from '../providers/kilo.js';
import { OpencodeProvider } from '../providers/opencode.js';
import { GooseProvider } from '../providers/goose.js';
import { JunieProvider } from '../providers/junie.js';
import { PiProvider } from '../providers/pi.js';
import { KimiProvider } from '../providers/kimi.js';
import { WorkerProcess, type SpawnResilienceConfig } from './WorkerProcess.js';
import type { SessionRegistry } from './SessionRegistry.js';
import {
  isProviderSessionUnavailableEvent,
  ProviderSessionUnavailableError,
} from '../../../core/runtime/providerSessionUnavailable.js';

interface ProviderServiceResolvers {
  getAuggieSessions?: (instanceId?: string) => AuggieSessionService;
  getGooseNative?: (instanceId?: string) => GooseNativeSessionService;
  getKiloNative?: (instanceId?: string) => KiloNativeSessionService;
  getOpencodeNative?: (instanceId?: string) => OpencodeNativeSessionService;
}

/**
 * How long `kill` waits for a worker's process to stop: past the 5 s after which WorkerProcess
 * follows SIGTERM with SIGKILL (both end the process at once on Windows).
 */
export const WORKER_STOP_WAIT_MS = 6000;

/** All `maxSessions` worker slots are taken, including idle chat workers; distinct from a held singleton. */
export class PoolCapacityError extends Error {
  constructor() { super('Max sessions reached'); this.name = 'PoolCapacityError'; }
}

export class PoolSourceBusyError extends Error {
  constructor() { super('The originating session is busy or already yielding'); this.name = 'PoolSourceBusyError'; }
}

export class PoolSourceStopError extends Error {
  constructor() { super('The originating session did not confirm shutdown'); this.name = 'PoolSourceStopError'; }
}

export class WorkerPool {
  private closing = false;
  private readonly sessionMcpConnections = new Map<string, Map<string, string>>();

  private workers = new Map<string, WorkerProcess>();
  /** Workers `kill` is waiting on, so a repeated kill shares that wait instead of adding another. */
  private readonly stopping = new Map<WorkerProcess, Promise<boolean>>();
  /** ADR-055: owner grants per Runtime session, memory-only, kept across that session's workers. */
  private readonly standingGrants = new Map<string, StandingGrants>();
  private readonly grantWaiters = new Set<() => void>();
  private externalExecutions = new Map<string, { provider: string; cancel: () => void }>();
  private externalSourceSessions = new Map<string, string>();
  private workerSingletonResources = new Map<string, string>();
  private config: CliRuntimeConfig;
  private registry: SessionRegistry;
  private gooseNative: GooseNativeSessionService;
  private kiloNative: KiloNativeSessionService;
  private auggieSessions: AuggieSessionService;
  private opencodeNative: OpencodeNativeSessionService;
  private readonly compatibility: ProviderCompatibilityService;
  private resolvers: ProviderServiceResolvers;

  constructor(
    config: CliRuntimeConfig,
    registry: SessionRegistry,
    gooseNative: GooseNativeSessionService,
    kiloNative: KiloNativeSessionService,
    auggieSessions: AuggieSessionService,
    opencodeNative: OpencodeNativeSessionService,
    compatibility: ProviderCompatibilityService,
    resolvers: ProviderServiceResolvers = {},
  ) {
    this.config = config;
    this.registry = registry;
    this.gooseNative = gooseNative;
    this.kiloNative = kiloNative;
    this.auggieSessions = auggieSessions;
    this.opencodeNative = opencodeNative;
    this.compatibility = compatibility;
    this.resolvers = resolvers;
  }

  get activeCount(): number {
    let count = this.externalExecutions.size;
    const yielding = new Set(this.externalSourceSessions.values());
    for (const [id, w] of this.workers) {
      if ((w.alive || w.processRunning) && !yielding.has(id)) count++;
    }
    return count;
  }

  /** Bounded native operations share worker admission/singletons, without creating a chat session. */
  reserveExternalExecution(id: string, provider: ProviderName, instanceId: string, cancel: () => void): () => void {
    if (this.closing) throw new Error('Runtime is shutting down');
    if (this.workers.has(id) || this.externalExecutions.has(id)) throw new Error('Execution already reserved');
    if (this.activeCount >= this.config.maxSessions) throw new PoolCapacityError();
    const instance = resolveProviderInstance(this.config, provider, instanceId);
    if (instance.commandConfig.singleton) this.reserveSingletonResource(instance.commandConfig.singleton, id);
    this.externalExecutions.set(id, { provider, cancel });
    let released = false;
    return () => {
      if (released) return; released = true;
      this.externalExecutions.delete(id); this.releaseSingletonResource(id);
    };
  }

  /**
   * A host-requested image may replace its own idle chat worker when they share a singleton,
   * or when the pool is full. It never chooses another chat to evict. The reservation owns the
   * source's slot during shutdown and holds singleton claims until process exit is confirmed.
   */
  async reserveExternalExecutionFromSession(
    id: string, provider: ProviderName, instanceId: string, cancel: () => void,
    sourceSessionId: string, signal?: AbortSignal,
  ): Promise<() => void> {
    if (this.closing) throw new Error('Runtime is shutting down');
    if (signal?.aborted) throw new PoolSourceStopError();
    const source = this.workers.get(sourceSessionId);
    const instance = resolveProviderInstance(this.config, provider, instanceId);
    const resource = instance.commandConfig.singleton;
    const needsYield = source && ((resource && this.workerSingletonResources.get(sourceSessionId) === resource)
      || this.activeCount >= this.config.maxSessions);
    if (!source || !needsYield) return this.reserveExternalExecution(id, provider, instanceId, cancel);
    if (sourceSessionId === id || source.busy || [...this.externalSourceSessions.values()].includes(sourceSessionId)) {
      throw new PoolSourceBusyError();
    }
    if (this.workers.has(id) || this.externalExecutions.has(id)) throw new Error('Execution already reserved');
    if (this.activeCount - (source.alive ? 1 : 0) >= this.config.maxSessions) throw new PoolCapacityError();
    if (resource) this.reserveSingletonResource(resource, id, sourceSessionId);
    this.externalSourceSessions.set(id, sourceSessionId);
    this.externalExecutions.set(id, { provider, cancel });
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.externalSourceSessions.delete(id);
      this.externalExecutions.delete(id);
      this.releaseSingletonResource(id);
    };
    try {
      if (!source.processRunning) {
        source.kill();
        if (this.workers.get(sourceSessionId) === source) {
          this.workers.delete(sourceSessionId);
          this.sessionMcpConnections.delete(sourceSessionId);
          this.registry.updateStatus(sourceSessionId, 'closed');
          this.releaseSingletonResource(sourceSessionId);
        }
      } else {
        await new Promise<void>((resolve, reject) => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          let finished = false;
          const cleanup = () => {
            if (timer) clearTimeout(timer);
            source.removeListener('process-stopped', stopped);
            signal?.removeEventListener('abort', aborted);
          };
          const stopped = () => { if (finished || source.processRunning) return; finished = true; cleanup(); resolve(); };
          const aborted = () => { if (finished) return; finished = true; cleanup(); reject(new PoolSourceStopError()); };
          source.on('process-stopped', stopped);
          signal?.addEventListener('abort', aborted, { once: true });
          try { source.kill(); } catch { aborted(); }
          if (!finished) { timer = setTimeout(aborted, 10000); timer.unref?.(); }
        });
      }
      if (this.closing) throw new Error('Runtime is shutting down');
      this.externalSourceSessions.delete(id);
      return release;
    } catch (error) {
      if (!source.processRunning) release();
      else {
        const stopped = () => {
          if (source.processRunning) return;
          source.removeListener('process-stopped', stopped); release();
        };
        source.on('process-stopped', stopped); // Retain claims through all Runtime-owned closures.
      }
      throw error;
    }
  }

  private resolveProvider(
    name: ProviderName,
    instanceId?: string,
    compatibilityProfile?: CompatibilityProfileSelection,
  ): { provider: Provider; commandConfig: CliRuntimeConfig['providerCommands'][ProviderName] } {
    const instance = resolveProviderInstance(this.config, name, instanceId);
    switch (name) {
      case 'auggie':
        return {
          provider: new AuggieProvider(
            this.resolvers.getAuggieSessions?.(instance.id) || this.auggieSessions,
            this.config.auggieMaxTurns,
          ),
          commandConfig: instance.commandConfig,
        };
      case 'codex':
        return {
          provider: new CodexProvider(compatibilityProfile),
          commandConfig: instance.commandConfig,
        };
      case 'antigravity':
        return {
          provider: instance.commandConfig.protocol === 'hosted' ? new HostedAcpProvider('antigravity') : new AntigravityProvider(compatibilityProfile),
          commandConfig: instance.commandConfig,
        };
      case 'grok':
        return {
          provider: instance.commandConfig.protocol === 'hosted' ? new HostedAcpProvider('grok') : new GrokProvider(compatibilityProfile),
          commandConfig: instance.commandConfig,
        };
      case 'cline':
        return {
          provider: new ClineProvider(compatibilityProfile),
          commandConfig: instance.commandConfig,
        };
      case 'devin':
        return {
          provider: new DevinProvider(),
          commandConfig: instance.commandConfig,
        };
      case 'muse':
        return {
          provider: instance.commandConfig.protocol === 'hosted' ? new MuseMspProvider() : new MuseProvider(compatibilityProfile),
          commandConfig: instance.commandConfig,
        };
      case 'claude':
        return {
          provider: new ClaudeProvider(compatibilityProfile),
          commandConfig: instance.commandConfig,
        };
      case 'copilot':
        return {
          provider: new CopilotProvider(compatibilityProfile),
          commandConfig: instance.commandConfig,
        };
      case 'cursor':
        return { provider: new CursorProvider(), commandConfig: instance.commandConfig };
      case 'kiro':
        return {
          provider: new KiroProvider(),
          commandConfig: instance.commandConfig,
        };
      case 'kilo':
        return {
          provider: new KiloProvider(
            this.resolvers.getKiloNative?.(instance.id) || this.kiloNative,
          ),
          commandConfig: instance.commandConfig,
        };
      case 'opencode':
        return {
          provider: new OpencodeProvider(
            this.resolvers.getOpencodeNative?.(instance.id) || this.opencodeNative,
          ),
          commandConfig: instance.commandConfig,
        };
      case 'pi':
        return {
          provider: new PiProvider({
            instructionsFile: instance.piInstructionsFile,
          }),
          commandConfig: instance.commandConfig,
        };
      case 'kimi':
        return {
          provider: instance.commandConfig.protocol === 'hosted' ? new HostedAcpProvider('kimi') : new KimiProvider(instance.commandConfig),
          commandConfig: instance.commandConfig,
        };
      case 'goose':
        return {
          provider: new GooseProvider(
            this.resolvers.getGooseNative?.(instance.id) || this.gooseNative,
          ),
          commandConfig: instance.commandConfig,
        };
      case 'junie':
        return {
          provider: new JunieProvider(instance.commandConfig),
          commandConfig: instance.commandConfig,
        };
      default:
        throw new Error(`Unknown provider: '${name}'. Valid: ${KNOWN_PROVIDERS.join(', ')}`);
    }
  }

  /** Latest provider-reported MCP server states for a session's live worker. */
  getSessionMcpConnections(sessionId: string): ReadonlyMap<string, string> | undefined {
    return this.sessionMcpConnections.get(sessionId);
  }

  getCapabilities(providerName: string, providerInstanceId?: string): ProviderCapabilities {
    const resolved = this.resolveProvider(
      providerName as ProviderName,
      providerInstanceId,
    );
    const capabilities = { ...resolved.provider.capabilities };
    if (resolved.commandConfig.runtime.mode !== 'native') {
      delete capabilities.interactions;
      delete capabilities.sessionCapabilities;
      delete capabilities.providerSessionPersistence;
    }
    return capabilities;
  }

  spawn(
    sessionId: string,
    providerName: string,
    opts: ProviderSpawnOptions,
    providerInstanceId?: string,
    launchEnv: Readonly<Record<string, string>> = {},
  ): WorkerProcess {
    if (this.closing) throw new Error('Runtime is shutting down');
    // ADR-006 rule 8: the one place every resume, recycle, wakeup and fork spawn passes.
    if (this.registry.get(sessionId)?.providerSessionUnavailable) throw new ProviderSessionUnavailableError();
    opts = providerSessionSpawnOptions(this.registry.get(sessionId), opts);
    if (opts.providerSessionPersistence === 'ephemeral'
      && !this.getCapabilities(providerName, providerInstanceId).providerSessionPersistence?.includes('ephemeral')) {
      throw new Error('This provider target does not support ephemeral sessions.');
    }
    if ([...this.externalSourceSessions.values()].includes(sessionId)
      || this.workers.get(sessionId)?.processRunning) throw new PoolSourceBusyError();
    if (this.activeCount >= this.config.maxSessions) {
      throw new Error(`Max sessions (${this.config.maxSessions}) reached`);
    }

    const instance = resolveProviderInstance(
      this.config,
      providerName as ProviderName,
      providerInstanceId,
    );
    const singletonResource = instance.commandConfig.singleton;
    let singletonReserved = false;
    let worker: WorkerProcess | undefined;
    let pluginExecutionId: string | undefined;

    try {
      if (singletonResource) {
        this.reserveSingletonResource(singletonResource, sessionId);
        singletonReserved = true;
      }

      const { provider, commandConfig } = this.resolveProvider(
        providerName as ProviderName,
        providerInstanceId,
        this.compatibility.getCachedAssessment(
          providerName as ProviderName,
          instance.id,
        )?.profile,
      );
      const resilience: SpawnResilienceConfig = {
        retries: this.config.spawnRetries,
        timeoutMs: resolveCliSpawnTimeoutMs(
          providerName as ProviderName,
          instance.timeoutMs,
          this.config.spawnTimeoutMs,
        ),
        idleTimeoutMs: instance.timeoutMs ?? this.config.messageIdleTimeoutMs,
      };
      const managed = hasManagedPluginExposure(this.config.sessionBaseDir, sessionId);
      const executionId = randomUUID();
      if (managed && (!['codex', 'claude'].includes(providerName) || commandConfig.runtime.mode !== 'native')) throw new Error('Managed Plugins require native Codex or Claude.');
      if (Object.keys(launchEnv).length > 0
        && (!provider.capabilities.sessionMcpServers || commandConfig.runtime.mode !== 'native')) {
        throw new Error('Session MCP servers require a supporting adapter in a native CLI runtime.');
      }
      if (opts.interactionHost && (commandConfig.runtime.mode !== 'native'
        || !provider.capabilities.interactions
        || opts.interactionHost.kinds.some(kind => !provider.capabilities.interactions!.kinds.includes(kind)))) {
        throw new Error('Provider does not support the requested interaction host.');
      }
      worker = new WorkerProcess(provider, opts, commandConfig, resilience, managed, launchEnv, sessionId,
        opts.interactionHost && provider.capabilities.interactions?.standingGrants ? this.standingGrantsFor(sessionId) : undefined);
      this.sessionMcpConnections.delete(sessionId);
      worker.on('native-session', nativeId => { this.registry.setProviderSessionId(sessionId, nativeId, !opts.resumeSessionId); });
      if (managed) {
        pluginExecutionId = executionId;
        recordManagedPluginRun(this.config.sessionBaseDir, sessionId, executionId);
        worker.on('process-stopped', () => { finishManagedPluginRun(this.config.sessionBaseDir, sessionId, executionId); });
      }

      worker.on('event', (event) => {
        if (isProviderSessionUnavailableEvent(event)) {
          if (this.workers.get(sessionId) !== worker) return;
          // ADR-006 rule 8: close for good before any consumer reads this event, and
          // never respawn the stale native id; the transcript owner starts a new session.
          this.registry.markProviderSessionUnavailable(sessionId, event.text);
          // Let the running turn's listener receive this event before the worker stops.
          setImmediate(() => { if (this.workers.get(sessionId) === worker) worker?.kill(); });
          return;
        }
        if ((event.type === 'init' || event.type === 'progress') && event.mcpServers
          && this.workers.get(sessionId) === worker) {
          // Claude reports every server at init; Codex reports one server per update.
          const connections = this.sessionMcpConnections.get(sessionId) ?? new Map<string, string>();
          for (const server of event.mcpServers) connections.set(server.name, server.status);
          this.sessionMcpConnections.set(sessionId, connections);
        }
        if ((event.type === 'init' || event.type === 'result') && event.sessionId) {
          if (this.registry.get(sessionId)?.providerSessionId !== event.sessionId) {
            try { this.registry.setProviderSessionId(sessionId, event.sessionId); }
            catch (error) { worker?.cancel(); worker?.emit('error', error instanceof Error ? error : new Error(String(error))); return; }
          }
          this.registry.updateStatus(sessionId, 'ready');
        }
      });

      const cleanupStoppedWorker = () => {
        // Ephemeral providers normally exit after each turn; keep the logical worker alive
        // unless it was explicitly killed.
        if (provider.ephemeral && worker?.alive) return;
        if (worker?.processRunning) return;
        if (this.workers.get(sessionId) === worker) {
          this.registry.updateStatus(sessionId, 'closed');
          this.workers.delete(sessionId);
          this.sessionMcpConnections.delete(sessionId);
          this.releaseSingletonResource(sessionId);
        }
      };
      worker.on('exit', cleanupStoppedWorker);
      worker.on('process-stopped', cleanupStoppedWorker);

      worker.on('error', (err) => {
        console.error(`[pool] Worker ${sessionId} error:`, err.message);
      });

      this.workers.set(sessionId, worker);
      if (!provider.ephemeral) {
        worker.start();
      }

      return worker;
    } catch (error) {
      if (pluginExecutionId && worker && !worker.startupHasOwnedProcess) finishManagedPluginRun(this.config.sessionBaseDir, sessionId, pluginExecutionId);
      if (worker && this.workers.get(sessionId) === worker) {
        this.workers.delete(sessionId);
      }
      if (singletonReserved) {
        this.releaseSingletonResource(sessionId);
      }
      throw error;
    }
  }

  private reserveSingletonResource(resource: string, sessionId: string, handoffSourceId?: string): void {
    for (const [activeSessionId, activeResource] of this.workerSingletonResources.entries()) {
      if (activeSessionId === sessionId || activeSessionId === handoffSourceId || activeResource !== resource) {
        continue;
      }

      const worker = this.workers.get(activeSessionId);
      if ((!worker || (!worker.alive && !worker.processRunning)) && !this.externalExecutions.has(activeSessionId)
        && ![...this.externalSourceSessions.values()].includes(activeSessionId)) {
        console.warn(
          `[pool] Reclaiming singleton '${resource}' from stale session '${activeSessionId}' `
          + '(worker missing or not alive). Exit handler may have been skipped.',
        );
        this.releaseSingletonResource(activeSessionId);
        continue;
      }

      throw new Error(
        `Provider singleton resource '${resource}' is already attached to active Cats session `
        + `'${activeSessionId}'. Close that session before starting another worker for this resource.`,
      );
    }

    this.workerSingletonResources.set(sessionId, resource);
  }

  private releaseSingletonResource(sessionId: string): void {
    this.workerSingletonResources.delete(sessionId);
  }

  standingGrantsFor(sessionId: string): StandingGrants {
    let grants = this.standingGrants.get(sessionId);
    if (!grants) {
      grants = new StandingGrants(Date.now, () => {
        for (const wake of this.grantWaiters) wake();
      });
      this.standingGrants.set(sessionId, grants);
    }
    return grants;
  }

  /** Only empty snapshots wait. Limit open requests and release disconnected hosts. */
  waitForStandingGrant(signal: AbortSignal): Promise<void> {
    if (signal.aborted || this.grantWaiters.size >= 16) return Promise.resolve();
    return new Promise(resolve => {
      const finish = () => {
        clearTimeout(timer);
        this.grantWaiters.delete(finish);
        signal.removeEventListener('abort', finish);
        resolve();
      };
      const timer = setTimeout(finish, 25_000);
      timer.unref();
      this.grantWaiters.add(finish);
      signal.addEventListener('abort', finish, { once: true });
    });
  }

  /** The grants a session holds, without creating an empty record. */
  existingStandingGrants(sessionId: string): StandingGrants | undefined {
    return this.standingGrants.get(sessionId);
  }

  /** ADR-055: every session that holds a grant now, so a host can show and stop them after its own restart. */
  standingGrantHolders(): Array<{ sessionId: string; standingGrants: StandingGrant[] }> {
    return [...this.standingGrants.entries()]
      .map(([sessionId, grants]) => ({ sessionId, standingGrants: grants.list() }))
      .filter((holder) => holder.standingGrants.length > 0);
  }

  forgetStandingGrants(sessionId: string): void {
    this.standingGrants.delete(sessionId);
  }

  get(sessionId: string): WorkerProcess | undefined {
    if ([...this.externalSourceSessions.values()].includes(sessionId)) return undefined;
    return this.workers.get(sessionId);
  }

  isAttached(sessionId: string): boolean {
    return Boolean(this.get(sessionId)?.alive);
  }

  cancel(sessionId: string): void {
    const worker = this.workers.get(sessionId);
    if (worker) {
      worker.cancel();
    }
  }

  /**
   * Kills a session's worker. The returned promise settles once its process has stopped (true), or
   * after `timeoutMs` (false); it never rejects, and a failure to kill still throws here. Until a
   * Windows process has exited it holds its working folder, so a caller about to remove that folder
   * (a sandbox on delete) awaits this. Killing a worker already being stopped kills it again and
   * joins the wait in progress, so repeated closes add no listeners; a caller whose own deadline
   * is later then waits out the rest of it.
   */
  kill(sessionId: string, timeoutMs = WORKER_STOP_WAIT_MS): Promise<boolean> {
    const worker = this.workers.get(sessionId);
    if (!worker) return Promise.resolve(true);
    // 'process-stopped' is never emitted from within kill(); the wait reads processRunning first anyway.
    worker.kill();
    return this.waitForStop(worker, timeoutMs);
  }

  /**
   * Waits, without killing anything, for the processes of a session's worker to stop, as `kill`
   * does. A worker no longer alive can still have one exiting: one whose stop outlasted its wait,
   * or whose output another process still holds open.
   */
  waitForStopped(sessionId: string, timeoutMs = WORKER_STOP_WAIT_MS): Promise<boolean> {
    const worker = this.workers.get(sessionId);
    return worker ? this.waitForStop(worker, timeoutMs) : Promise.resolve(true);
  }

  /**
   * Settles true once the worker's process has stopped, or false after `timeoutMs`. One wait per
   * worker at a time: a second caller joins it, and waits on alone if its own deadline is later.
   */
  private waitForStop(worker: WorkerProcess, timeoutMs: number): Promise<boolean> {
    if (!worker.processRunning) return Promise.resolve(true);
    if (timeoutMs <= 0) return Promise.resolve(false);
    const deadline = Date.now() + timeoutMs;
    const pending = this.stopping.get(worker);
    // The pending wait's own cleanup was registered first, so it has left the map when this runs.
    if (pending) return pending.then(stopped => stopped || this.waitForStop(worker, deadline - Date.now()));
    const stopped = new Promise<boolean>(resolve => {
      const check = () => {
        if (worker.processRunning) return;
        clearTimeout(timer);
        worker.removeListener('process-stopped', check);
        resolve(true);
      };
      const timer = setTimeout(() => {
        worker.removeListener('process-stopped', check);
        resolve(false);
      }, timeoutMs);
      timer.unref?.();
      worker.on('process-stopped', check);
    });
    this.stopping.set(worker, stopped);
    void stopped.then(() => { if (this.stopping.get(worker) === stopped) this.stopping.delete(worker); });
    return stopped;
  }

  killAll(): void {
    for (const execution of this.externalExecutions.values()) execution.cancel();
    for (const [id, worker] of this.workers) {
      worker.kill();
    }
  }

  /** Keep Runtime alive until native close callbacks persist their lifetime receipts. */
  async killAllAndWait(timeoutMs = WORKER_STOP_WAIT_MS): Promise<boolean> {
    this.closing = true;
    const workers = [...this.workers.values()].filter(worker => worker.processRunning);
    if (!workers.length) { this.killAll(); return true; }
    return new Promise<boolean>((resolve, reject) => {
      let finished = false;
      const cleanup = () => {
        clearTimeout(timer);
        for (const worker of workers) worker.removeListener('process-stopped', check);
      };
      const finish = (stopped: boolean) => {
        if (finished) return; finished = true;
        cleanup(); resolve(stopped);
      };
      const check = () => { if (workers.every(worker => !worker.processRunning)) finish(true); };
      const timer = setTimeout(() => finish(false), timeoutMs);
      for (const worker of workers) worker.on('process-stopped', check);
      try { this.killAll(); check(); }
      catch (error) { finished = true; cleanup(); reject(error); }
    });
  }

  status() {
    const providers: Record<string, number> = {};
    let busy = this.externalExecutions.size;
    let idle = 0;

    for (const worker of this.workers.values()) {
      if (!worker.alive) continue;
      if (worker.busy) busy++;
      else idle++;
    }

    for (const [sessionId] of this.workers) {
      const session = this.registry.get(sessionId);
      if (session) {
        providers[session.providerName] = (providers[session.providerName] ?? 0) + 1;
      }
    }
    for (const execution of this.externalExecutions.values()) providers[execution.provider] = (providers[execution.provider] ?? 0) + 1;

    return {
      active: this.activeCount,
      busy,
      idle,
      maxSessions: this.config.maxSessions,
      providers,
    };
  }
}

function resolveCliSpawnTimeoutMs(
  providerName: ProviderName,
  instanceTimeoutMs: number | undefined,
  fallbackTimeoutMs: number,
): number {
  if (typeof instanceTimeoutMs === 'number') {
    return instanceTimeoutMs;
  }
  return fallbackTimeoutMs;
}
