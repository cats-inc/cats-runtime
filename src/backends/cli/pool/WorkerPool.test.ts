import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig, resolveProviderInstance } from '../config.js';
import { PoolCapacityError, PoolSourceBusyError, WorkerPool } from './WorkerPool.js';
import { SessionRegistry } from './SessionRegistry.js';
import { supportsGrokImage } from '../media/grokImage.js';
import { supportsMuseImage } from '../media/museImage.js';
import { supportsAntigravityImage } from '../media/antigravityImage.js';

describe('WorkerPool', () => {
  it('closes a session for good when its provider reports the native session is gone (ADR-006 rule 8)', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'cats-runtime-workerpool-gone-'));
    try {
      const config = loadConfig({ HOME: root, USERPROFILE: '' }, {
        providerYaml: 'providers: { grok: { instances: { native: {} } } }',
      });
      const dataDir = path.join(root, 'data');
      const registry = new SessionRegistry(dataDir, undefined, config.providerDefaultInstances, config.providerDefaultTargets);
      registry.create({ id: 'session-1', providerName: 'grok', cwd: root });
      registry.setProviderSessionId('session-1', 'stale-native');
      registry.updateStatus('session-1', 'ready');
      const pool = new WorkerPool(config, registry, {} as never, {} as never, {} as never, {} as never,
        { getCachedAssessment: () => undefined } as never);
      const worker = pool.spawn('session-1', 'grok', { cwd: root, resumeSessionId: 'stale-native' });
      const seen: string[] = [];
      worker.on('event', event => { seen.push(`${event.type}:${registry.get('session-1')?.status}`); });

      worker.emit('event', { type: 'error', text: 'No saved copy of session stale-native was found remotely.',
        code: 'provider_session_unavailable' });

      // The turn's own listener already sees a closed session, so nothing restores it to ready.
      expect(seen).toEqual(['error:closed']);
      expect(registry.get('session-1')?.providerSessionUnavailable).toMatchObject({
        providerSessionId: 'stale-native', reason: expect.stringContaining('No saved copy'),
      });
      await new Promise(resolve => setImmediate(resolve));
      expect(pool.get('session-1')).toBeUndefined();

      // The marker survives a Runtime restart.
      const reloaded = new SessionRegistry(dataDir, undefined, config.providerDefaultInstances, config.providerDefaultTargets);
      expect(reloaded.get('session-1')).toMatchObject({
        status: 'closed',
        providerSessionUnavailable: { providerSessionId: 'stale-native' },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('leaves untyped provider errors to the turn', () => {
    const config = loadConfig({ HOME: '/tmp/cats-runtime-workerpool-test', USERPROFILE: '' }, {
      providerYaml: 'providers: { grok: { instances: { native: {} } } }',
    });
    const registry = new SessionRegistry(undefined, undefined, config.providerDefaultInstances, config.providerDefaultTargets);
    registry.create({ id: 'session-1', providerName: 'grok', cwd: '/tmp/cats-runtime-workerpool-test' });
    registry.updateStatus('session-1', 'ready');
    const pool = new WorkerPool(config, registry, {} as never, {} as never, {} as never, {} as never,
      { getCachedAssessment: () => undefined } as never);
    const worker = pool.spawn('session-1', 'grok', { cwd: '/tmp/cats-runtime-workerpool-test' });
    worker.emit('event', { type: 'error', text: 'Not signed in.' });
    expect(registry.get('session-1')?.status).toBe('ready');
    expect(registry.get('session-1')?.providerSessionUnavailable).toBeUndefined();
    expect(pool.get('session-1')).toBe(worker);
    pool.killAll();
  });

  it('resolves hosted capabilities per target and excludes hosted protocols from bounded raw media', () => {
    for (const provider of ['grok', 'muse', 'antigravity', 'kimi'] as const) {
      const config = loadConfig({ HOME: '/tmp/cats-runtime-workerpool-test', USERPROFILE: '' }, {
        providerYaml: `providers: { ${provider}: { instances: { native: {}, hosted: { protocol: hosted } } } }`,
      });
      const registry = new SessionRegistry(undefined, undefined, config.providerDefaultInstances, config.providerDefaultTargets);
      const pool = new WorkerPool(config, registry, {} as never, {} as never, {} as never, {} as never,
        { getCachedAssessment: () => undefined } as never);
      expect(pool.getCapabilities(provider, 'native').interactions).toBeUndefined();
      expect(pool.getCapabilities(provider, 'hosted').interactions?.version).toBe(1);
      expect(pool.getCapabilities(provider, 'hosted').sessionMcpServers).toBe(provider !== 'antigravity');
      if (provider === 'kimi') continue;
      const hosted = resolveProviderInstance(config, provider, 'hosted');
      expect(({ grok: supportsGrokImage, muse: supportsMuseImage, antigravity: supportsAntigravityImage })[provider](hosted)).toBe(false);
    }
  });
  it('shares admission, singleton ownership and shutdown with bounded external executions', () => {
    const config = loadConfig({ HOME: '/tmp/cats-runtime-workerpool-test', USERPROFILE: '' }, {
      providerYaml: 'providers: { grok: { instances: { native: {} } } }',
    });
    const instance = resolveProviderInstance(config, 'grok');
    instance.commandConfig.singleton = 'test:grok-image';
    config.maxSessions = 2;
    const registry = new SessionRegistry(undefined, undefined, config.providerDefaultInstances, config.providerDefaultTargets);
    const pool = new WorkerPool(config, registry, {} as never, {} as never,
      {} as never, {} as never, { getCachedAssessment: () => undefined } as never);
    let cancelled = 0;
    const release = pool.reserveExternalExecution('image-1', 'grok', instance.id, () => { cancelled++; });
    expect(pool.activeCount).toBe(1);
    expect(() => pool.reserveExternalExecution('image-2', 'grok', instance.id, () => {})).toThrow(/singleton/);
    config.maxSessions = 1;
    expect(() => pool.spawn('chat-1', 'grok', { cwd: '/tmp/cats-runtime-workerpool-test' }, instance.id)).toThrow(/Max sessions/);
    // A full pool is a capacity error, which callers report differently from a held singleton.
    expect(() => pool.reserveExternalExecution('image-3', 'grok', instance.id, () => {})).toThrow(PoolCapacityError);
    pool.killAll(); expect(cancelled).toBe(1);
    expect(pool.activeCount).toBe(1); // Killing is not evidence of process exit.
    release(); release(); expect(pool.activeCount).toBe(0);
    pool.reserveExternalExecution('image-2', 'grok', instance.id, () => {})();
  });
  it('gives Antigravity separate startup and message silence budgets', () => {
    const config = loadConfig({
      HOME: '/tmp/cats-runtime-workerpool-test',
      USERPROFILE: '',
    }, {
      providerYaml: 'providers: { antigravity: { instances: { native: {} } } }',
    });

    const registry = new SessionRegistry(
      undefined,
      undefined,
      config.providerDefaultInstances,
      config.providerDefaultTargets,
    );
    const pool = new WorkerPool(
      config,
      registry,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { getCachedAssessment: () => undefined } as never,
    );

    const worker = pool.spawn('session-1', 'antigravity', {
      cwd: '/tmp/cats-runtime-workerpool-test',
    });

    expect((worker as unknown as { spawnResilience: { timeoutMs: number } }).spawnResilience)
      .toMatchObject({
        timeoutMs: 30_000,
        idleTimeoutMs: 120_000,
      });
  });

  it('prefers provider-instance timeout over the global spawn timeout', () => {
    const config = loadConfig({
      HOME: '/tmp/cats-runtime-workerpool-test',
      USERPROFILE: '',
    }, {
      providerYaml: 'providers: { antigravity: { instances: { native: {} } } }',
    });
    const antigravityInstance = resolveProviderInstance(config, 'antigravity');
    config.providerInstances!.antigravity[antigravityInstance.id] = {
      ...antigravityInstance,
      timeoutMs: 45_000,
    };

    const registry = new SessionRegistry(
      undefined,
      undefined,
      config.providerDefaultInstances,
      config.providerDefaultTargets,
    );
    const pool = new WorkerPool(
      config,
      registry,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { getCachedAssessment: () => undefined } as never,
    );

    const worker = pool.spawn('session-1', 'antigravity', {
      cwd: '/tmp/cats-runtime-workerpool-test',
    });

    expect((worker as unknown as { spawnResilience: { timeoutMs: number } }).spawnResilience)
      .toMatchObject({
        timeoutMs: 45_000,
        idleTimeoutMs: 45_000,
      });
  });

  it('passes custom idle budgets and preserves an instance timeout of zero', () => {
    const config = loadConfig({
      HOME: '/tmp/cats-runtime-workerpool-test', USERPROFILE: '', CATS_RUNTIME_MESSAGE_IDLE_TIMEOUT_MS: '90000',
    }, { providerYaml: 'providers: { antigravity: { instances: { native: {} } } }' });
    const registry = new SessionRegistry(undefined, undefined, config.providerDefaultInstances, config.providerDefaultTargets);
    const pool = new WorkerPool(config, registry, {} as never, {} as never, {} as never, {} as never,
      { getCachedAssessment: () => undefined } as never);
    const options = { cwd: '/tmp/cats-runtime-workerpool-test' };
    const first = pool.spawn('custom-idle', 'antigravity', options);
    expect((first as unknown as { spawnResilience: { timeoutMs: number; idleTimeoutMs: number } }).spawnResilience)
      .toMatchObject({ timeoutMs: 30_000, idleTimeoutMs: 90_000 });
    resolveProviderInstance(config, 'antigravity').timeoutMs = 0;
    const disabled = pool.spawn('disabled-idle', 'antigravity', options);
    expect((disabled as unknown as { spawnResilience: { timeoutMs: number; idleTimeoutMs: number } }).spawnResilience)
      .toMatchObject({ timeoutMs: 0, idleTimeoutMs: 0 });
  });

  it('rejects a second active worker for the same configured singleton resource', () => {
    const config = loadConfig({
      HOME: '/tmp/cats-runtime-workerpool-test',
      USERPROFILE: '',
    }, {
      providerYaml: 'providers: { antigravity: { instances: { native: {} } } }',
    });
    const antigravityInstance = resolveProviderInstance(config, 'antigravity');
    config.providerDefaultInstances!.antigravity = 'singleton';
    config.providerInstances!.antigravity = {
      singleton: {
        ...antigravityInstance,
        id: 'singleton',
        commandConfig: {
          ...antigravityInstance.commandConfig,
          singleton: 'test:shared-browser',
        },
      },
    };

    const registry = new SessionRegistry(
      undefined,
      undefined,
      config.providerDefaultInstances,
      config.providerDefaultTargets,
    );
    const pool = new WorkerPool(
      config,
      registry,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { getCachedAssessment: () => undefined } as never,
    );
    const first = pool.spawn('singleton-session-1', 'antigravity', {
      cwd: '/tmp/cats-runtime-workerpool-test',
    }, 'singleton');
    expect(first.alive).toBe(true);

    expect(() => pool.spawn('singleton-session-2', 'antigravity', {
      cwd: '/tmp/cats-runtime-workerpool-test',
    }, 'singleton')).toThrow(
      "Provider singleton resource 'test:shared-browser' is already attached "
      + "to active Cats session 'singleton-session-1'",
    );

    pool.kill('singleton-session-1');
    expect(() => pool.spawn('singleton-session-2', 'antigravity', {
      cwd: '/tmp/cats-runtime-workerpool-test',
    }, 'singleton')).not.toThrow();
  });
});


describe('kill waits for the worker process to stop (its working folder is busy until then on Windows)', () => {
  function running() {
    const cwd = path.join(tmpdir(), 'cats-runtime-workerpool-kill');
    const config = loadConfig({ HOME: cwd, USERPROFILE: '' }, { providerYaml: 'providers: { grok: { instances: { native: {} } } }' });
    const registry = new SessionRegistry(undefined, undefined, config.providerDefaultInstances, config.providerDefaultTargets);
    const pool = new WorkerPool(config, registry, {} as never, {} as never, {} as never, {} as never,
      { getCachedAssessment: () => undefined } as never);
    const worker = pool.spawn('session-1', 'grok', { cwd });
    // A pure worker-state fixture: a provider process counts as running until the stub stops it.
    const owned = (worker as unknown as { ownedGenerations: Set<number> }).ownedGenerations;
    owned.add(1);
    const stop = () => { owned.delete(1); worker.emit('process-stopped'); };
    return { pool, worker, stop };
  }

  it('settles only once the process has stopped', async () => {
    const { pool, worker, stop } = running();
    const listeners = worker.listenerCount('process-stopped');
    worker.kill = vi.fn(() => { setTimeout(stop, 20); });
    let settled = false;
    const killed = pool.kill('session-1').then((stopped) => { settled = true; return stopped; });
    expect(worker.listenerCount('process-stopped')).toBe(listeners + 1);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(worker.kill).toHaveBeenCalledOnce();
    expect(settled).toBe(false);
    await expect(killed).resolves.toBe(true);
    expect(worker.listenerCount('process-stopped')).toBe(listeners);
  });

  it('kills again but shares one wait when a worker is already being stopped', async () => {
    const { pool, worker, stop } = running();
    const listeners = worker.listenerCount('process-stopped');
    worker.kill = vi.fn();
    const first = pool.kill('session-1');
    const second = pool.kill('session-1');
    expect(worker.kill).toHaveBeenCalledTimes(2);
    expect(worker.listenerCount('process-stopped')).toBe(listeners + 1);
    stop();
    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    expect(worker.listenerCount('process-stopped')).toBe(listeners);
  });

  it('lets a later caller wait out its own deadline after a shorter shared wait ends', async () => {
    const { pool, worker, stop } = running();
    const listeners = worker.listenerCount('process-stopped');
    worker.kill = vi.fn();
    const short = pool.kill('session-1', 20);
    const long = pool.kill('session-1', 60_000);
    await expect(short).resolves.toBe(false);
    expect(worker.listenerCount('process-stopped')).toBe(listeners + 1);
    stop();
    await expect(long).resolves.toBe(true);
    expect(worker.listenerCount('process-stopped')).toBe(listeners);
  });

  it('gives up after the bound without rejecting or leaving a listener, and settles at once with nothing running', async () => {
    const { pool, worker } = running();
    const listeners = worker.listenerCount('process-stopped');
    worker.kill = vi.fn();
    await expect(pool.kill('session-1', 20)).resolves.toBe(false);
    expect(worker.listenerCount('process-stopped')).toBe(listeners);
    await expect(pool.kill('no-such-session')).resolves.toBe(true);
    (worker as unknown as { ownedGenerations: Set<number> }).ownedGenerations.clear();
    await expect(pool.kill('session-1', 60_000)).resolves.toBe(true);
  });

  it('still throws a failure to kill to its caller, and leaves no listener behind', () => {
    const { pool, worker } = running();
    const before = worker.listenerCount('process-stopped');
    worker.kill = vi.fn(() => { throw new Error('kill failed'); });
    expect(() => pool.kill('session-1')).toThrow('kill failed');
    expect(worker.listenerCount('process-stopped')).toBe(before);
  });

  it('waits for a worker no longer alive without killing it, and at once for a session it has no worker for', async () => {
    const { pool, worker, stop } = running();
    worker.kill = vi.fn();
    Object.defineProperty(worker, 'alive', { value: false });
    let settled = false;
    const waited = pool.waitForStopped('session-1').then((stopped) => { settled = true; return stopped; });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(settled).toBe(false);
    stop();
    await expect(waited).resolves.toBe(true);
    expect(worker.kill).not.toHaveBeenCalled();
    await expect(pool.waitForStopped('no-such-session')).resolves.toBe(true);
  });
});

describe('standing grant holders (ADR-055)', () => {
  it('wakes every idle reader on add and releases timed-out or aborted reads', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'cats-runtime-workerpool-watch-'));
    const config = loadConfig({ HOME: root, USERPROFILE: '' }, { providerYaml: 'providers: { kimi: { instances: { native: {} } } }' });
    const registry = new SessionRegistry(path.join(root, 'data'), undefined, config.providerDefaultInstances, config.providerDefaultTargets);
    const pool = new WorkerPool(config, registry, {} as never, {} as never, {} as never, {} as never,
      { getCachedAssessment: () => undefined } as never);
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const first = pool.waitForStandingGrant(controller.signal);
      controller.abort();
      await first;
      await pool.waitForStandingGrant(controller.signal);
      expect(vi.getTimerCount()).toBe(0);
      const timeout = pool.waitForStandingGrant(new AbortController().signal);
      await vi.advanceTimersByTimeAsync(25_000);
      await timeout;
      const readers = Array.from({ length: 16 }, () => pool.waitForStandingGrant(new AbortController().signal));
      expect(vi.getTimerCount()).toBe(16);
      await pool.waitForStandingGrant(new AbortController().signal);
      pool.standingGrantsFor('new').add('command', { until: 'session' });
      await Promise.all(readers);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('lists only sessions that hold an unexpired grant, and forgets removed sessions', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'cats-runtime-workerpool-grants-'));
    try {
      const config = loadConfig({ HOME: root, USERPROFILE: '' }, { providerYaml: 'providers: { kimi: { instances: { native: {} } } }' });
      const registry = new SessionRegistry(path.join(root, 'data'), undefined, config.providerDefaultInstances, config.providerDefaultTargets);
      const pool = new WorkerPool(config, registry, {} as never, {} as never, {} as never, {} as never,
        { getCachedAssessment: () => undefined } as never);
      pool.standingGrantsFor('granted').add('computer_use', { until: 'session' });
      pool.standingGrantsFor('expired').add('command', { until: 'time', durationMs: -1 });
      pool.standingGrantsFor('revoked').add('file', { until: 'session' });
      pool.existingStandingGrants('revoked')!.revoke();
      pool.standingGrantsFor('removed').add('file', { until: 'session' });
      pool.forgetStandingGrants('removed');
      expect(pool.standingGrantHolders()).toEqual([{ sessionId: 'granted',
        standingGrants: [expect.objectContaining({ category: 'computer_use', until: 'session' })] }]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('originating-session image resource handoff', () => {
  function fixture() {
    const cwd = path.join(tmpdir(), 'cats-idle-image-handoff');
    const config = loadConfig({ HOME: cwd, USERPROFILE: '' }, {
      providerYaml: 'providers: { grok: { instances: { native: {}, other: {} } } }',
    });
    const instance = resolveProviderInstance(config, 'grok', 'native');
    const other = resolveProviderInstance(config, 'grok', 'other');
    instance.commandConfig.singleton = 'test:image-target'; other.commandConfig.singleton = 'test:other-source';
    config.maxSessions = 2;
    const registry = new SessionRegistry(undefined, undefined, config.providerDefaultInstances, config.providerDefaultTargets);
    const pool = new WorkerPool(config, registry, {} as never, {} as never, {} as never, {} as never,
      { getCachedAssessment: () => undefined } as never);
    return { cwd, config, instance, other, pool };
  }

  it('yields only the originating idle worker and reuses its capacity and singleton', async () => {
    const { cwd, config, instance, pool } = fixture(); config.maxSessions = 1;
    const source = pool.spawn('source-chat', 'grok', { cwd }, instance.id);
    expect(source.processRunning).toBe(false);
    const release = await pool.reserveExternalExecutionFromSession('image-one', 'grok', instance.id, () => {}, 'source-chat');
    expect(source.alive).toBe(false); expect(pool.get('source-chat')).toBeUndefined();
    expect(pool.activeCount).toBe(1);
    expect(() => pool.spawn('other-chat', 'grok', { cwd }, instance.id)).toThrow(/Max sessions/);
    release(); release(); expect(pool.activeCount).toBe(0);
    const resumed = pool.spawn('source-chat', 'grok', { cwd }, instance.id);
    expect(resumed.alive).toBe(true); pool.killAll();
  });

  it('refuses a busy originating worker without stopping it', async () => {
    const { cwd, instance, pool } = fixture();
    const source = pool.spawn('source-chat', 'grok', { cwd }, instance.id);
    // A pure worker-state fixture: no provider process is launched.
    (source as unknown as { isBusy: boolean }).isBusy = true;
    await expect(pool.reserveExternalExecutionFromSession('image-one', 'grok', instance.id, () => {}, 'source-chat'))
      .rejects.toBeInstanceOf(PoolSourceBusyError);
    expect(source.alive).toBe(true); expect(pool.activeCount).toBe(1);
    (source as unknown as { isBusy: boolean }).isBusy = false; pool.killAll();
  });

  it('does not evict an unrelated singleton holder when the pool is full', async () => {
    const { cwd, instance, other, pool } = fixture();
    const unrelated = pool.spawn('unrelated-chat', 'grok', { cwd }, instance.id);
    const source = pool.spawn('source-chat', 'grok', { cwd }, other.id);
    await expect(pool.reserveExternalExecutionFromSession('image-one', 'grok', instance.id, () => {}, 'source-chat'))
      .rejects.toThrow(/singleton/);
    expect(unrelated.alive).toBe(true); expect(source.alive).toBe(true); expect(pool.activeCount).toBe(2);
    pool.killAll();
  });
});
