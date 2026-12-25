import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ProviderModelCatalogService } from '../src/core/models/providerModelCatalog.js';
import { resolveProviderSelection } from '../src/core/models/providerSelectionResolution.js';
import { buildProviderAdvancedKnowledge } from '../src/core/models/providerAdvancedKnowledge.js';
import { createCatalogSnapshot, readCatalogFactory } from '../src/catalogs/resolver.js';
import { convertLegacyCatalog, type LegacyMigrationScope } from '../src/catalogs/conversion.js';
import { applyCatalogPatch, previewCatalogPatch } from '../src/catalogs/patch.js';
import type { CatalogScope } from '../src/catalogs/types.js';
import { assertCatalogBinding } from '../src/catalogs/bindings.js';
import type { ProviderTargetDescriptor } from '../src/core/providerCatalog.js';
import { PiProvider } from '../src/backends/cli/providers/pi.js';
import { GooseProvider } from '../src/backends/cli/providers/goose.js';
import { JunieProvider } from '../src/backends/cli/providers/junie.js';
import { KiroProvider } from '../src/backends/cli/providers/kiro.js';
import { AuggieProvider } from '../src/backends/cli/providers/auggie.js';
import { CopilotProvider } from '../src/backends/cli/providers/copilot.js';
import { AntigravityProvider } from '../src/backends/cli/providers/antigravity.js';
import { ClaudeProvider } from '../src/backends/cli/providers/claude.js';
import { CodexProvider } from '../src/backends/cli/providers/codex.js';
import { MuseProvider } from '../src/backends/cli/providers/muse.js';
import { detectKimiSignInRegion } from '../src/backends/cli/kimi/catalogBasis.js';
import { createCatalogBasisDetector, findDetectedBasisIndex } from '../src/core/models/catalogBasisDetection.js';
import { createRuntimeTestEnv, createRuntimeTestPaths, ensureRuntimeTestDirs } from './support/runtimeTestPaths.js';
import { cleanupTempDirWithRetries } from './tempCleanup.js';

const packageRoot = resolve('.');
const factory = readCatalogFactory({ packageRoot, runtimeRoot: resolve('tmp/unused-readonly-profile') });
const snapshot = createCatalogSnapshot(factory.source);
function target(scope: CatalogScope): ProviderTargetDescriptor {
  return { providerName: scope.provider, backend: scope.backend, instanceId: 'fixture', defaultTarget: true,
    ...(scope.backend !== 'cli' ? { remoteInstance: { id: 'fixture', providerName: scope.provider,
      backend: scope.backend, transport: scope.transport } } : {}) } as ProviderTargetDescriptor;
}
function knowledge(scope: CatalogScope) {
  const current = createCatalogSnapshot(JSON.stringify({ schema_version: 2, catalogs: [scope] }));
  return buildProviderAdvancedKnowledge(target(scope), {
    provider: scope.provider, backend: scope.backend, instance: 'fixture', source: 'static', cache: null,
    catalogRevision: current.catalogRevision, defaultModel: scope.models.find(m => m.default)?.id ?? null,
    models: scope.models.map(({ id, label, default: isDefault }) => ({ id, label, default: isDefault })), warnings: [],
  }, { snapshot: current });
}

describe('factory and executable catalog projections', () => {
  it.each(snapshot.document.catalogs)('projects every entry and explicit binding in $provider/$backend/$transport', scope => {
    const k = knowledge(scope);
    expect(k.catalog.entries.map(e => e.label)).toEqual(scope.models.map(e => e.label));
    for (const model of scope.models) {
      const selected = resolveProviderSelection(k, { entryId: model.id, entryMode: 'explicit', catalogRevision: k.catalog.catalogRevision });
      expect(selected.resolution.controls).toMatchObject(model.execution.fixed_controls ?? {});
      expect(selected.execution.model).toBe(model.execution.variants?.[0]?.model ?? model.execution.model);
      expect(selected.execution.provider).toBe(model.execution.variants?.[0]?.provider ?? model.execution.provider);
      expect(selected.resolution.catalogRevision).toBe(k.catalog.catalogRevision);
      for (const variant of model.execution.variants ?? []) {
        expect(resolveProviderSelection(k, { entryId: model.id, entryMode: 'explicit', controls: variant.when }).execution.model).toBe(variant.model);
      }
      expect(k.catalog.entries.find(e => e.id === model.id)?.default).toBe(model.default);
    }
  });

  it('preserves model-specific descriptions, defaults, and no-default Muse menus', () => {
    const grok = knowledge(snapshot.document.catalogs.find(s => s.provider === 'grok')!);
    const high = (id: string) => grok.catalog.entries.find(e => e.id === id)
      ?.controls?.[0].values?.find(v => typeof v === 'object' && v.value === 'high');
    expect(high('grok-4.7')).toMatchObject({ description: 'Thorough reasoning and quality. Recommended.' });
    expect(high('grok-4.7-build-fast')).toMatchObject({ description: 'Thorough reasoning and quality. Recommended.' });
    expect(high('grok-4.6')).toMatchObject({ description: expect.stringContaining('Higher implementation') });
    expect(high('grok-4.5')).toMatchObject({ description: expect.stringContaining('Highest implementation') });
    const muse = knowledge(snapshot.document.catalogs.find(s => s.provider === 'muse')!);
    expect(muse.catalog.entries.map(e => e.controls?.[0].values?.length)).toEqual([6, 6, 6, 6, 5]);
    expect(muse.catalog.entries.every(e => !e.default && !e.controlDefaults)).toBe(true);
    expect(muse.catalog.controls.flatMap(c => c.values ?? []).every(v => typeof v !== 'object' || !v.label.includes('(default)'))).toBe(true);
  });

  it('sends the 2026-12-26 Antigravity, Claude, Codex and Muse rows as their exact model and effort', () => {
    const full = (provider: string) => knowledge(snapshot.document.catalogs.find(s =>
      s.provider === provider && s.backend === 'cli' && s.selection_mode === 'full')!);
    const select = (provider: string, entryId: string, controls?: Record<string, string>) =>
      resolveProviderSelection(full(provider), { entryId, entryMode: 'explicit', ...(controls ? { controls } : {}) });
    const tail = (args: string[]) => args.slice(args.indexOf('--model'));

    const agy = (entryId: string, controls?: Record<string, string>) => {
      const selected = select('antigravity', entryId, controls);
      const provider = new AntigravityProvider();
      provider.prepareEphemeralTurn({ message: 'Say hi' });
      return tail(provider.buildSpawnArgs({ cwd: '/tmp', model: selected.execution.model,
        modelControls: selected.resolution.controls }));
    };
    expect(agy('gemini-4-hydrogen-low')[1]).toBe('gemini-4-hydrogen-low');
    expect(agy('gemini-4-neon-low', { 'antigravity.effort': 'xhigh' })[1]).toBe('gemini-4-neon-xhigh');
    expect(agy('gemini-4-carbon-low', { 'antigravity.effort': 'high' })[1]).toBe('gemini-4-carbon-high');
    expect(agy('gemini-helium-low', { 'antigravity.effort': 'medium' })[1]).toBe('gemini-helium-medium');
    expect(agy('gemini-pro-orchestrator-neon')[1]).toBe('gemini-pro-orchestrator-neon');
    expect(agy('gemini-pro-orchestrator')[1]).toBe('gemini-pro-orchestrator');
    expect(() => agy('gemini-pro-orchestrator-g1-pro')).toThrow();

    const fable = select('claude', 'claude-fable-5-2');
    expect(tail(new ClaudeProvider().buildSpawnArgs({ cwd: '/tmp', model: fable.execution.model,
      modelControls: fable.resolution.controls })).slice(0, 4)).toEqual(['--model', 'claude-fable-5-2', '--effort', 'medium']);
    expect(select('claude', 'fable').execution.model).toBe('claude-fable-5-1');
    // The aliases moved to 5.6 in Claude Code 2.1.354; the 5.5 models run under their full ids.
    const claude = full('claude').catalog.entries;
    expect(['opus', 'sonnet', 'claude-opus-5-5', 'claude-sonnet-5-5'].map(id =>
      [claude.find(e => e.id === id)?.label, select('claude', id).execution.model])).toEqual([
      ['Opus 5.6', 'opus'], ['Sonnet 5.6', 'sonnet'], ['Opus 5.5', 'claude-opus-5-5'], ['Sonnet 5.5', 'claude-sonnet-5-5'],
    ]);
    expect(claude.filter(e => e.default).map(e => e.id)).toEqual(['opus']);
    expect(claude.some(e => e.id === 'claude-sonnet-4-6')).toBe(false);

    const astra = select('codex', 'gpt-6.3-astra', { 'codex.reasoning_effort': 'persistent' });
    expect(new CodexProvider().buildSpawnArgs({ cwd: '/tmp', model: astra.execution.model,
      modelControls: astra.resolution.controls })).toEqual(expect.arrayContaining(['model="gpt-6.3-astra"', 'model_reasoning_effort="persistent"']));
    expect(() => select('codex', 'gpt-6.2-astra', { 'codex.reasoning_effort': 'persistent' })).toThrow();

    const ember = select('muse', 'muse-ember-1.1', { 'muse.reasoning_effort': 'max' });
    const muse = new MuseProvider();
    muse.prepareEphemeralTurn({ message: 'Say hi' });
    const museArgs = muse.buildSpawnArgs({ cwd: '/tmp', model: ember.execution.model, modelControls: ember.resolution.controls });
    expect(museArgs.slice(museArgs.indexOf('--model'), museArgs.indexOf('--model') + 2)).toEqual(['--model', 'muse-ember-1.1']);
    expect(museArgs.slice(museArgs.indexOf('--reasoning-effort'), museArgs.indexOf('--reasoning-effort') + 2))
      .toEqual(['--reasoning-effort', 'max']);
  });

  it('starts Junie effort at each model\'s first picker value and emits it as --effort', () => {
    const junie = knowledge(snapshot.document.catalogs.find(s => s.provider === 'junie' && s.backend === 'cli')!);
    expect(junie.catalog.entries).toHaveLength(20);
    expect(junie.catalog.entries.slice(0, 2).map(e => e.id)).toEqual(['Gemini 3.7 Flash', 'Junie Lite']);
    expect(junie.catalog.entries.filter(e => e.default)).toEqual([]);
    // The picker shows no effort default, so none is declared and resolution uses the first value.
    expect(junie.catalog.entries.every(e => !e.controlDefaults)).toBe(true);
    const effort = (entryId: string, controls?: Record<string, string>) => resolveProviderSelection(junie,
      { entryId, entryMode: 'explicit', ...(controls ? { controls } : {}) }).resolution.controls['junie.reasoning_effort'];
    expect(effort('GPT-5.6 Sol')).toBe('none');
    expect(effort('Junie Lite')).toBe('none');
    expect(effort('GPT-6.1 Sol')).toBe('low');
    expect(() => effort('GPT-6.1 Sol', { 'junie.reasoning_effort': 'none' })).toThrow();
    expect(effort('Gemini 3.6 Flash')).toBe('minimal');
    expect(effort('Gemini 3.7 Flash')).toBe('low');
    expect(effort('Claude Opus 5.5', { 'junie.reasoning_effort': 'xhigh' })).toBe('xhigh');
    expect(() => effort('Gemini 3.7 Flash', { 'junie.reasoning_effort': 'xhigh' })).toThrow();
    // --model accepts aliases and setting IDs; Junie rejects picker names as an invalid model.
    const executed = junie.catalog.entries.map(e =>
      resolveProviderSelection(junie, { entryId: e.id, entryMode: 'explicit' }).execution.model);
    expect(executed.filter(model => !/^[a-z0-9][a-z0-9.-]*$/.test(model))).toEqual([]);
    const selection = resolveProviderSelection(junie, { entryId: 'GPT-5.6 Sol', entryMode: 'explicit' });
    const args = new JunieProvider().buildSpawnArgs({ cwd: '/tmp', model: selection.execution.model,
      modelControls: selection.resolution.controls });
    expect(args.slice(args.indexOf('--model'), args.indexOf('--model') + 2)).toEqual(['--model', 'gpt-5.6-sol']);
    expect(args.slice(args.indexOf('--effort'), args.indexOf('--effort') + 2)).toEqual(['--effort', 'none']);
  });

  it('starts Kiro effort at each row\'s own V3 default and sends --effort only where offered', () => {
    const kiro = knowledge(snapshot.document.catalogs.find(s => s.provider === 'kiro' && s.backend === 'cli')!);
    expect(kiro.catalog.entries).toHaveLength(22);
    expect(kiro.catalog.entries[0].id).toBe('auto');
    // auto is the session's current model in the V3 config and default_model in --list-models;
    // neither is a catalog default.
    expect(kiro.catalog.entries.some(e => e.default)).toBe(false);
    // First-row initialization only: no default flag and no effort controls on auto.
    expect(kiro.catalog.defaultSelection).toEqual(expect.objectContaining({ entryId: 'auto', entryMode: 'explicit' }));
    expect(kiro.catalog.defaultSelection?.controls).toBeUndefined();
    // Every effort row carries the defaultEffortLevel Kiro 2.30.0 reports for it.
    expect(kiro.catalog.entries.filter(e => e.controls?.length).every(e => e.controlDefaults?.['kiro.reasoning_effort'])).toBe(true);
    expect(kiro.catalog.entries.filter(e => !e.controls?.length).every(e => !e.controlDefaults)).toBe(true);
    const resolve = (entryId: string, controls?: Record<string, string>) => resolveProviderSelection(kiro,
      { entryId, entryMode: 'explicit', ...(controls ? { controls } : {}) });
    const spawn = (entryId: string, controls?: Record<string, string>) => {
      const selected = resolve(entryId, controls);
      return new KiroProvider().buildSpawnArgs({ cwd: '/tmp',
        model: selected.execution.model, modelControls: selected.resolution.controls });
    };
    const effort = (entryId: string) => resolve(entryId).resolution.controls['kiro.reasoning_effort'];
    expect(effort('claude-opus-5.5')).toBe('medium');
    expect(effort('claude-sonnet-5.5')).toBe('high');
    expect(effort('claude-opus-4.7')).toBe('xhigh');
    expect(effort('claude-opus-4.6')).toBe('high');
    expect(effort('gpt-5.6-sol')).toBe('high');
    expect(resolve('claude-opus-4.7', { 'kiro.reasoning_effort': 'xhigh' })
      .resolution.controls['kiro.reasoning_effort']).toBe('xhigh');
    expect(() => resolve('claude-opus-4.6', { 'kiro.reasoning_effort': 'xhigh' })).toThrow();
    expect(() => resolve('claude-haiku-4.5', { 'kiro.reasoning_effort': 'low' })).toThrow();
    expect(effort('claude-haiku-5.5')).toBe('medium');
    expect(effort('kimi-k3')).toBe('max');
    const sonnet = spawn('claude-sonnet-5.5', { 'kiro.reasoning_effort': 'max' });
    expect(sonnet.slice(sonnet.indexOf('--model'), sonnet.indexOf('--model') + 4))
      .toEqual(['--model', 'claude-sonnet-5.5', '--effort', 'max']);

    const auto = spawn('auto');
    expect(auto.slice(auto.indexOf('--model'), auto.indexOf('--model') + 2)).toEqual(['--model', 'auto']);
    expect(auto).not.toContain('--effort');
    expect(spawn('claude-haiku-4.5')).not.toContain('--effort');
    const sol = spawn('gpt-5.6-sol');
    expect(sol.slice(sol.indexOf('--model'), sol.indexOf('--model') + 4))
      .toEqual(['--model', 'gpt-5.6-sol', '--effort', 'high']);
  });

  it('lists the full Auggie picker and sends each model\'s JSON-backed effort separately', () => {
    const auggie = knowledge(snapshot.document.catalogs.find(s => s.provider === 'auggie' && s.backend === 'cli')!);
    expect(auggie.catalog.entries).toHaveLength(37);
    expect(auggie.catalog.entries.slice(0, 7).map(e => e.id)).toEqual(['gpt-6-astra', 'gpt-6-1-sol', 'gpt-6-luna',
      'claude-fable-5-1', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']);
    expect(auggie.catalog.entries.filter(e => e.default).map(e => e.id)).toEqual(['claude-opus-5-5']);
    expect(auggie.catalog.defaultSelection).toEqual(expect.objectContaining({ entryId: 'claude-opus-5-5', entryMode: 'explicit' }));
    // No effort default is observed; first-value initialization is explicitly transported.
    expect(auggie.catalog.entries.every(e => !e.controlDefaults)).toBe(true);
    expect(auggie.catalog.entries.find(e => e.id === 'butler_b')?.label).toBe('Prism (GPT)');
    const spawn = (entryId: string) => {
      const selected = resolveProviderSelection(auggie, { entryId, entryMode: 'explicit' });
      return new AuggieProvider({} as never, 10).buildSpawnArgs({ cwd: '/tmp',
        model: selected.execution.model, modelControls: selected.resolution.controls });
    };
    for (const entry of auggie.catalog.entries) {
      const args = spawn(entry.id);
      expect(args.slice(args.indexOf('--model'), args.indexOf('--model') + 2)).toEqual(['--model', entry.id]);
      const effort = entry.controls?.find(c => c.key === 'auggie.reasoning_effort')?.values?.[0];
      if (effort && typeof effort === 'object') {
        expect(args.slice(args.indexOf('--reasoning-effort'), args.indexOf('--reasoning-effort') + 2))
          .toEqual(['--reasoning-effort', effort.value]);
      } else expect(args).not.toContain('--reasoning-effort');
    }
    expect(auggie.catalog.entries.find(e => e.id === 'gemini-4-argon')?.controls?.[0].values)
      .toMatchObject(['low', 'medium', 'high'].map(value => ({ value, label: value })));
  });

  it('lists the Pi openai-codex channel a ChatGPT account can run, with thinking defaulting to medium', () => {
    const pi = knowledge(snapshot.document.catalogs.find(s => s.provider === 'pi' && s.backend === 'cli')!);
    expect(pi.catalog.entries).toHaveLength(7);
    expect(pi.catalog.entries[0].id).toBe('openai-codex/gpt-5.6-luna');
    expect(pi.catalog.entries.some(e => e.id === 'openai-codex/gpt-5.5')).toBe(false);
    // Labels are bare model ids; the openai-codex channel is shown once, as the scope basis.
    expect(pi.catalog.entries.every(e => e.label === e.id.replace(/^openai-codex\//, ''))).toBe(true);
    expect(pi.catalog.basis).toEqual({ channel: { id: 'openai-codex', label: 'openai-codex' } });
    // Pi's model selector marks no factory default model; its thinking selector marks medium.
    expect(pi.catalog.entries.some(e => e.default)).toBe(false);
    const spawn = (entryId: string, controls?: Record<string, string>) => {
      const selected = resolveProviderSelection(pi, { entryId, entryMode: 'explicit', ...(controls ? { controls } : {}) });
      return new PiProvider().buildSpawnArgs({ cwd: '/tmp', model: selected.execution.model,
        modelProvider: selected.execution.provider, modelControls: selected.resolution.controls });
    };
    expect(spawn('openai-codex/gpt-5.6-luna')).toEqual([
      '--mode', 'rpc', '--provider', 'openai-codex', '--model', 'gpt-5.6-luna', '--thinking', 'medium',
    ]);
    expect(spawn('openai-codex/gpt-6-sol', { 'pi.thinking': 'max' }).slice(-2)).toEqual(['--thinking', 'max']);
    expect(spawn('openai-codex/gpt-5.6-luna', { 'pi.thinking': 'off' }).slice(-2)).toEqual(['--thinking', 'off']);
    // Levels follow each model's thinkingLevelMap: Astra and 6.1 Sol have no off.
    expect(() => spawn('openai-codex/gpt-6-astra', { 'pi.thinking': 'off' })).toThrow();
    expect(() => spawn('openai-codex/gpt-6.1-sol', { 'pi.thinking': 'off' })).toThrow();
    expect(spawn('openai-codex/gpt-6.1-sol', { 'pi.thinking': 'max' }).slice(-4)).toEqual(['--model', 'gpt-6.1-sol', '--thinking', 'max']);
    expect(() => spawn('openai-codex/gpt-5.5')).toThrow();
  });

  it('carries each recorded basis in the advanced catalog without changing selection or arguments', () => {
    const scopeOf = (provider: string) => snapshot.document.catalogs.find(s => s.provider === provider && s.backend === 'cli')!;
    const basisOf = (provider: string) => knowledge(scopeOf(provider)).catalog.basis;
    expect(basisOf('pi')).toEqual({ channel: { id: 'openai-codex', label: 'openai-codex' } });
    expect(basisOf('goose')).toEqual({ channel: { id: 'chatgpt_codex', label: 'chatgpt_codex' } });
    expect(basisOf('cline')).toEqual({ channel: { id: 'cline-pass', label: 'cline-pass' } });
    expect(basisOf('opencode')).toEqual({ channel: { id: 'opencode-go', label: 'opencode-go' } });
    expect(basisOf('kilo')).toEqual({ channel: { id: 'kilo', label: 'kilo' } });
    expect(basisOf('copilot')).toEqual({ plan: { label: 'Copilot Pro' } });
    // First-party lists change through remote updates, not a channel or plan: no basis.
    for (const provider of ['claude', 'codex', 'antigravity', 'grok', 'muse']) expect(basisOf(provider)).toBeUndefined();

    // The field is display-only: the same selection spawns the same arguments without it.
    const pi = scopeOf('pi');
    const { basis: _basis, ...withoutBasis } = pi;
    const spawn = (scope: CatalogScope) => {
      const k = knowledge(scope);
      const selected = resolveProviderSelection(k, { entryId: 'openai-codex/gpt-6-sol', entryMode: 'explicit',
        controls: { 'pi.thinking': 'high' } });
      return new PiProvider().buildSpawnArgs({ cwd: '/tmp', model: selected.execution.model,
        modelProvider: selected.execution.provider, modelControls: selected.resolution.controls });
    };
    expect(spawn(pi)).toEqual(spawn(withoutBasis as CatalogScope));
    expect(spawn(pi)).toEqual(['--mode', 'rpc', '--provider', 'openai-codex', '--model', 'gpt-6-sol', '--thinking', 'high']);
  });

  it('builds each Copilot plan basis separately and spawns the same arguments for the same row (SPEC-045)', () => {
    const factoryCopilot = snapshot.document.catalogs.find(s => s.provider === 'copilot' && s.backend === 'cli')!;
    const plus: CatalogScope = { ...structuredClone(factoryCopilot), cli_version: undefined, last_updated: undefined,
      basis: { id: 'pro-plus', plan: { label: 'Copilot Pro+' } } };
    const current = createCatalogSnapshot(factory.source, JSON.stringify({ schema_version: 2, catalogs: [plus] }));
    const knowledgeOf = (basisId?: string) => {
      const scope = current.document.catalogs.filter(s => s.provider === 'copilot' && s.backend === 'cli')
        .find(s => basisId === undefined || s.basis?.id === basisId)!;
      return buildProviderAdvancedKnowledge(target(scope), {
        provider: 'copilot', backend: 'cli', instance: 'fixture', source: 'static', cache: null,
        catalogRevision: current.catalogRevision, defaultModel: null,
        models: scope.models.map(({ id, label, default: isDefault }) => ({ id, label, default: isDefault })), warnings: [],
      }, { snapshot: current, basisId });
    };
    const pro = knowledgeOf();
    const proPlus = knowledgeOf('pro-plus');
    expect(pro.catalog.basisId).toBeUndefined();
    expect(proPlus.catalog.basisId).toBe('pro-plus');
    expect(pro.catalog.bases?.map(b => [b.id, b.label, b.detected])).toEqual([[undefined, 'Copilot Pro', false], ['pro-plus', 'Copilot Pro+', false]]);
    expect(pro.catalog.capture).toEqual({ cliVersion: factoryCopilot.cli_version, lastUpdated: factoryCopilot.last_updated });
    expect(proPlus.catalog.capture).toEqual({});
    expect(proPlus.catalog.support.provenance?.manifestId).toBe('copilot/cli/#pro-plus');
    // A plan basis is display data: the same row and controls spawn the same arguments.
    const spawn = (k: ReturnType<typeof knowledgeOf>, basisId?: string) => {
      const selected = resolveProviderSelection(k, { ...(basisId ? { basisId } : {}), entryId: 'grok-4.7', entryMode: 'explicit',
        controls: { 'copilot.reasoning_effort': 'xhigh', 'copilot.context': 'long_context' } });
      return new CopilotProvider().buildSpawnArgs({ cwd: '/tmp', model: selected.execution.model, modelControls: selected.resolution.controls });
    };
    expect(spawn(proPlus, 'pro-plus')).toEqual(spawn(pro));
  });

  it('detects the Kimi region basis from the region marker alone (SPEC-045 FR-6, scenario 7)', () => {
    const factoryKimi = snapshot.document.catalogs.find(s => s.provider === 'kimi' && s.backend === 'cli')!;
    // SPEC-045 FR-9: the factory scope records the global region as its id-less first basis.
    expect(factoryKimi.basis).toEqual({ region: { id: 'global', label: 'global (kimi.ai)' } });
    const global: CatalogScope = structuredClone(factoryKimi);
    const mainland: CatalogScope = { ...structuredClone(factoryKimi),
      basis: { id: 'mainland-cn', region: { id: 'mainland-cn', label: 'mainland-cn (kimi.com)' } } };
    const current = createCatalogSnapshot(factory.source, JSON.stringify({ schema_version: 2, catalogs: [global, mainland] }));
    const kimiHome = mkdtempSync(join(tmpdir(), 'cats-kimi-home-'));
    try {
      writeFileSync(join(kimiHome, 'region'), 'global\n');
      // A file where credentials/ belongs: any attempt to list or read sign-ins would fail.
      writeFileSync(join(kimiHome, 'credentials'), 'not a directory');
      const kimiTarget = { providerName: 'kimi', backend: 'cli', instanceId: 'fixture', defaultTarget: true,
        cliInstance: { id: 'fixture', providerName: 'kimi',
          commandConfig: { path: 'kimi', runner: 'direct', runtime: { mode: 'native' } } } } as ProviderTargetDescriptor;
      const detect = createCatalogBasisDetector({ KIMI_CODE_HOME: kimiHome });
      expect(detect(kimiTarget)).toEqual({ region: 'global' });
      const build = (basisId?: string, from = current) => buildProviderAdvancedKnowledge(kimiTarget, {
        provider: 'kimi', backend: 'cli', instance: 'fixture', source: 'static', cache: null,
        catalogRevision: from.catalogRevision, defaultModel: null,
        models: factoryKimi.models.map(({ id, label }) => ({ id, label })), warnings: [],
      }, { snapshot: from, basisId, detectBasis: () => detect(kimiTarget) }).catalog;
      // The factory alone has one basis: it shows the region but offers no basis select.
      const factoryOnly = build(undefined, snapshot);
      expect(factoryOnly.basis).toEqual({ region: { id: 'global', label: 'global (kimi.ai)' } });
      expect(factoryOnly.bases).toBeUndefined();
      expect(factoryOnly.capture).toEqual({ cliVersion: factoryKimi.cli_version, lastUpdated: factoryKimi.last_updated });
      expect(build().bases?.map(b => [b.id, b.label, b.detected]))
        .toEqual([[undefined, 'global (kimi.ai)', true], ['mainland-cn', 'mainland-cn (kimi.com)', false]]);
      expect(build('mainland-cn').bases?.map(b => b.detected)).toEqual([true, false]);
      writeFileSync(join(kimiHome, 'region'), 'mainland-cn');
      expect(build().bases?.map(b => b.detected)).toEqual([false, true]);
      // WSL, Docker and remote targets sign in somewhere else, so nothing local is read.
      const wsl = structuredClone(kimiTarget);
      wsl.cliInstance!.commandConfig.runtime = { mode: 'wsl', distro: 'Ubuntu' } as never;
      expect(detect(wsl)).toBeNull();
      expect(detect({ ...kimiTarget, providerName: 'copilot' })).toBeNull();
    } finally {
      cleanupTempDirWithRetries(kimiHome);
    }
  });

  it('reads only the region marker and marks a basis only when exactly one matches', () => {
    const reads: string[] = [];
    const reader = (text: string | Error) => (path: string) => {
      reads.push(path);
      if (text instanceof Error) throw text;
      return text;
    };
    expect(detectKimiSignInRegion(join('home', 'kimi'), reader(' mainland-cn \r\n'))).toBe('mainland-cn');
    expect(reads).toEqual([join('home', 'kimi', 'region')]);
    expect(detectKimiSignInRegion('h', reader('{"token":"x"}'))).toBeNull();
    expect(detectKimiSignInRegion('h', reader(new Error('ENOENT')))).toBeNull();
    const scope = (basis: CatalogScope['basis']) => ({ basis }) as CatalogScope;
    const plans = [
      scope({ region: { id: 'global', label: 'global' }, plan: { id: 'free', label: 'Free' } }),
      scope({ id: 'pro', region: { id: 'global', label: 'global' }, plan: { id: 'pro', label: 'Pro' } }),
    ];
    expect(findDetectedBasisIndex(plans, { region: 'global' })).toBe(-1);
    expect(findDetectedBasisIndex(plans, { region: 'global', plan: 'pro' })).toBe(1);
    expect(findDetectedBasisIndex(plans, { region: 'mainland-cn' })).toBe(-1);
    expect(findDetectedBasisIndex(plans, {})).toBe(-1);
    expect(findDetectedBasisIndex(plans, null)).toBe(-1);
  });

  it('lists the Copilot Pro picker with Luna as default and first-value effort, context and tier', () => {
    const copilot = knowledge(snapshot.document.catalogs.find(s => s.provider === 'copilot' && s.backend === 'cli')!);
    expect(copilot.catalog.entries).toHaveLength(16);
    expect(copilot.catalog.entries.slice(0, 4).map(e => e.id)).toEqual(['auto', 'mai-code-2', 'mai-code-2-flash', 'gpt-5.6-luna']);
    expect(copilot.catalog.entries.filter(e => e.default).map(e => e.id)).toEqual(['gpt-5.6-luna']);
    // Plan-unavailable picker rows (Pro+ only) are omitted.
    expect(copilot.catalog.entries.some(e => /opus|fable|astra|sol|^gpt-5\.5$/.test(e.id))).toBe(false);
    const withContext = copilot.catalog.entries.filter(e => e.controls?.some(c => c.key === 'copilot.context'));
    expect(withContext).toHaveLength(8);
    const spawn = (entryId: string, controls?: Record<string, string>) => {
      const selected = resolveProviderSelection(copilot, { entryId, entryMode: 'explicit', ...(controls ? { controls } : {}) });
      const args = new CopilotProvider().buildSpawnArgs({ cwd: '/tmp',
        model: selected.execution.model, modelControls: selected.resolution.controls });
      return args.slice(args.indexOf('--model'));
    };
    expect(spawn('gpt-5.6-luna')).toEqual(['--model', 'gpt-5.6-luna', '--effort', 'none', '--context', 'default']);
    // One Context figure means no context control.
    expect(spawn('gemini-4-hydrogen', { 'copilot.reasoning_effort': 'xhigh' }))
      .toEqual(['--model', 'gemini-4-hydrogen', '--effort', 'xhigh']);
    expect(spawn('gemini-helium')).toEqual(['--model', 'gemini-helium', '--effort', 'minimal']);
    expect(spawn('mai-code-2')).toEqual(['--model', 'mai-code-2', '--effort', 'low']);
    expect(spawn('kimi-k3.1-pro')).toEqual(['--model', 'kimi-k3.1-pro', '--effort', 'low']);
    expect(spawn('claude-sonnet-5.6', { 'copilot.reasoning_effort': 'max', 'copilot.context': 'long_context' }))
      .toEqual(['--model', 'claude-sonnet-5.6', '--effort', 'max', '--context', 'long_context']);
    expect(spawn('grok-4.7', { 'copilot.reasoning_effort': 'xhigh', 'copilot.context': 'long_context' }))
      .toEqual(['--model', 'grok-4.7', '--effort', 'xhigh', '--context', 'long_context']);
    expect(spawn('claude-sonnet-5.5', { 'copilot.reasoning_effort': 'max', 'copilot.context': 'long_context' }))
      .toEqual(['--model', 'claude-sonnet-5.5', '--effort', 'max', '--context', 'long_context']);
    expect(() => spawn('gpt-5.4-mini')).toThrow();
    expect(spawn('auto')).toEqual(['--model', 'auto', '--auto-tier', 'balance']);
    expect(() => spawn('auto', { 'copilot.auto_tier': 'fast' })).toThrow();
    expect(spawn('claude-haiku-4.5')).toEqual(['--model', 'claude-haiku-4.5']);
    expect(spawn('claude-haiku-5.5', { 'copilot.reasoning_effort': 'max', 'copilot.context': 'long_context' }))
      .toEqual(['--model', 'claude-haiku-5.5', '--effort', 'max', '--context', 'long_context']);
    // Rows the plan no longer includes (2026-10-03) are gone from the catalog.
    expect(copilot.catalog.entries.some(e => ['gemini-3.6-flash', 'gemini-3.5-flash', 'kimi-k2.7-code'].includes(e.id))).toBe(false);
    // 1.0.129: gone from the picker, outside the plan, or disabled by the organization's policy (MAI Code 2.1).
    expect(copilot.catalog.entries.some(e => ['gpt-5.6-terra', 'grok-4.6', 'gemini-3.8-flash', 'mai-code-1.1-flash',
      'kimi-k3', 'mai-code-2.1'].includes(e.id))).toBe(false);
    expect(() => spawn('gpt-5.4-mini', { 'copilot.context': 'long_context' })).toThrow();
  });

  it('lists the full Goose chatgpt_codex channel with Off first and sends each effort as its model suffix', () => {
    const goose = knowledge(snapshot.document.catalogs.find(s => s.provider === 'goose' && s.backend === 'cli')!);
    expect(goose.catalog.entries.map(e => e.id)).toEqual(['gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.6',
      'gpt-5.5', 'gpt-5.4'].map(id => `chatgpt_codex/${id}`));
    expect(goose.catalog.entries.map(e => e.label)).toEqual(goose.catalog.entries.map(e => e.id.slice('chatgpt_codex/'.length)));
    expect(goose.catalog.entries.every(e => !e.default && !e.controlDefaults)).toBe(true);
    const spawn = (entryId: string, effort?: string) => {
      const selected = resolveProviderSelection(goose, { entryId, entryMode: 'explicit',
        ...(effort ? { controls: { 'goose.thinking_effort': effort } } : {}) });
      const args = new GooseProvider().buildSpawnArgs({ cwd: '/tmp', model: selected.execution.model,
        modelProvider: selected.execution.provider, modelControls: selected.resolution.controls });
      return args.slice(args.indexOf('--provider'), args.indexOf('--model') + 2);
    };
    expect(spawn('chatgpt_codex/gpt-5.6-sol')).toEqual(['--provider', 'chatgpt_codex', '--model', 'gpt-5.6-sol-none']);
    expect(spawn('chatgpt_codex/gpt-5.5', 'low')).toEqual(['--provider', 'chatgpt_codex', '--model', 'gpt-5.5-low']);
    expect(spawn('chatgpt_codex/gpt-5.6', 'medium')).toEqual(['--provider', 'chatgpt_codex', '--model', 'gpt-5.6-medium']);
    expect(spawn('chatgpt_codex/gpt-5.6-terra', 'high')).toEqual(['--provider', 'chatgpt_codex', '--model', 'gpt-5.6-terra-high']);
    // Goose parses no -max suffix; Max is -xhigh.
    expect(spawn('chatgpt_codex/gpt-5.4', 'max')).toEqual(['--provider', 'chatgpt_codex', '--model', 'gpt-5.4-xhigh']);
    expect(() => spawn('chatgpt_codex/gpt-5.6-luna', 'xhigh')).toThrow();
    const scope = snapshot.document.catalogs.find(s => s.provider === 'goose' && s.backend === 'cli')!;
    expect(() => assertCatalogBinding(scope, 'goose.thinking_effort', 'ultra')).toThrow(/supports only off, low, medium, high, max/);
  });

  it('emits copilot.context and copilot.auto_tier for an unknown model id from data alone', () => {
    const copilot = knowledge({ provider: 'copilot', backend: 'cli', selection_mode: 'full', models: [{
      id: 'fixture-unlisted-model', label: 'fixture-unlisted-model',
      execution: { model: 'fixture-unlisted-model' },
      controls: [
        { key: 'copilot.context', label: 'Context', kind: 'enum', scope: 'both',
          values: [{ value: 'fixture-context', label: 'fixture-context' }] },
        { key: 'copilot.auto_tier', label: 'Tier', kind: 'enum', scope: 'both',
          values: [{ value: 'fixture-tier', label: 'fixture-tier' }] },
      ],
    }] });
    const selected = resolveProviderSelection(copilot, { entryId: 'fixture-unlisted-model', entryMode: 'explicit' });
    const args = new CopilotProvider().buildSpawnArgs({ cwd: '/tmp',
      model: selected.execution.model, modelControls: selected.resolution.controls });
    expect(args.slice(args.indexOf('--model'))).toEqual(['--model', 'fixture-unlisted-model',
      '--context', 'fixture-context', '--auto-tier', 'fixture-tier']);
  });

  it('emits kiro.reasoning_effort for an unknown model id from data alone', () => {
    const kiro = knowledge({ provider: 'kiro', backend: 'cli', selection_mode: 'full', models: [{
      id: 'fixture-unlisted-model', label: 'fixture-unlisted-model',
      execution: { model: 'fixture-unlisted-model' },
      controls: [{ key: 'kiro.reasoning_effort', label: 'Effort', kind: 'enum', scope: 'both',
        values: [{ value: 'fixture-effort', label: 'fixture-effort' }] }],
    }] });
    const selected = resolveProviderSelection(kiro, { entryId: 'fixture-unlisted-model', entryMode: 'explicit' });
    const args = new KiroProvider().buildSpawnArgs({ cwd: '/tmp',
      model: selected.execution.model, modelControls: selected.resolution.controls });
    expect(args.slice(args.indexOf('--model'), args.indexOf('--model') + 4))
      .toEqual(['--model', 'fixture-unlisted-model', '--effort', 'fixture-effort']);
  });

  it('emits Auggie effort for an unknown model from data and rejects another entry\'s values', () => {
    const auggie = knowledge({ provider: 'auggie', backend: 'cli', selection_mode: 'full', models: [{
      id: 'fixture-unlisted-model', label: 'Fixture model', execution: { model: 'fixture-unlisted-model' },
      controls: [{ key: 'auggie.reasoning_effort', label: 'Effort', kind: 'enum', scope: 'both',
        values: [{ value: 'fixture-effort', label: 'Fixture effort' }] }],
    }, { id: 'fixture-no-effort', label: 'No effort', execution: { model: 'fixture-no-effort' }, controls: [] }] });
    const selected = resolveProviderSelection(auggie, { entryId: 'fixture-unlisted-model', entryMode: 'explicit' });
    const provider = new AuggieProvider({} as never);
    const args = provider.buildSpawnArgs({ cwd: '/tmp', model: selected.execution.model,
      modelControls: selected.resolution.controls });
    expect(args.slice(args.indexOf('--model'))).toEqual(['--model', 'fixture-unlisted-model',
      '--reasoning-effort', 'fixture-effort']);
    expect(selected.resolution.controls).toEqual({ 'auggie.reasoning_effort': 'fixture-effort' });
    expect(() => resolveProviderSelection(auggie, { entryId: 'fixture-no-effort', entryMode: 'explicit',
      controls: { 'auggie.reasoning_effort': 'fixture-effort' } })).toThrow();
    expect(provider.buildSpawnArgs({ cwd: '/tmp', model: 'custom-model' })).not.toContain('--reasoning-effort');
    expect(() => provider.buildSpawnArgs({ cwd: '/tmp', modelControls: {
      'auggie.reasoning_effort': 'invalid\nvalue',
    } })).toThrow('Unsupported Auggie reasoning effort.');
  });

  it('validates controls against the selected entry and omits request-only session defaults', () => {
    const control = { key: 'ollama.temperature', label: 'Temperature', kind: 'number' as const,
      scope: 'both' as const, minimum: 0, maximum: 2, default: 1 };
    const k = knowledge({ provider: 'ollama', backend: 'local', transport: 'ollama', selection_mode: 'discovery', models: [
      { id: 'wide', label: 'Wide', execution: { model: 'wide' }, controls: [control] },
      { id: 'narrow', label: 'Narrow', execution: { model: 'narrow' }, controls: [{ ...control, maximum: 1 }] },
      { id: 'request', label: 'Request', execution: { model: 'request' }, controls: [{ ...control, scope: 'request' }] },
    ] });
    expect(() => resolveProviderSelection(k, { entryId: 'narrow', entryMode: 'explicit', controls: { 'ollama.temperature': 1.5 } })).toThrow();
    expect(resolveProviderSelection(k, { entryId: 'request', entryMode: 'explicit' }).resolution.controls).toEqual({});
  });

  it('changes UI and actual adapter arguments with a data-only unknown ID and rejects stale revisions', ({ onTestFinished }) => {
    const root = mkdtempSync(join(tmpdir(), 'cats-data-invocation-'));
    onTestFinished(() => cleanupTempDirWithRetries(root));
    const paths = createRuntimeTestPaths(root); ensureRuntimeTestDirs(paths);
    const config = { ...paths, providerDefaultTargets: { pi: { backend: 'cli', instance: 'fixture' } },
      providerDefaultInstances: {}, providerInstances: { pi: { fixture: { id: 'fixture', providerName: 'pi',
        commandConfig: { path: 'pi', runner: 'auto', runtime: { mode: 'native' } } } } },
      providerCommands: {}, remoteProviderCatalog: { api: {}, local: {}, agent: {} } };
    const run = vi.fn(() => { throw new Error('Managed catalog must not probe'); });
    const service = new ProviderModelCatalogService(config as never, { env: createRuntimeTestEnv(root), piModelDiscoveryRunner: { run } });
    const before = service.getImmediateAdvancedKnowledge('pi');
    const original = resolveProviderSelection(before, { entryId: before.catalog.entries[0].id, entryMode: 'explicit' });
    writeFileSync(paths.curatedModelCatalogPath, JSON.stringify({ schema_version: 2, catalogs: [{
      provider: 'pi', backend: 'cli', selection_mode: 'shortlist', models: [{ id: 'only-in-test/Case.Sensitive',
        label: 'A completely new label [subscription]', execution: { model: 'Case.Sensitive', provider: 'subscription-new', fixed_controls: { 'pi.thinking': 'high' } } }],
    }] }));
    service.reloadCatalogs(before.catalog.catalogRevision!);
    const next = service.getImmediateAdvancedKnowledge('pi');
    expect(next.catalog.entries.map(e => e.label)).toEqual(['A completely new label [subscription]']);
    const selected = resolveProviderSelection(next, next.catalog.defaultSelection!);
    expect(new PiProvider().buildSpawnArgs({ cwd: root, model: selected.execution.model,
      modelProvider: selected.execution.provider, modelControls: selected.resolution.controls })).toEqual([
      '--mode', 'rpc', '--provider', 'subscription-new', '--model', 'Case.Sensitive', '--thinking', 'high',
    ]);
    expect(() => resolveProviderSelection(next, { ...next.catalog.defaultSelection!, catalogRevision: before.catalog.catalogRevision })).toThrow(/Catalog changed/);
    expect(original.resolution.controls).toEqual({ 'pi.thinking': 'medium' });
    expect(run).not.toHaveBeenCalled();
    expect(new GooseProvider().buildSpawnArgs({ cwd: root, model: 'Unlisted.Model', modelProvider: 'new-subscription',
      modelControls: { 'goose.thinking_effort': 'off' } }).join(' ')).toContain('Unlisted.Model-none');
  });
});

describe('explicit conversion and safe patch apply', () => {
  it('converts all frozen legacy scopes without a normalizer or dropping scopes', () => {
    const source = readFileSync('tests/fixtures/catalog-schema1/factory-before-cutover.json', 'utf8');
    const mapping = JSON.parse(readFileSync('config/catalog-schema1-migration.json', 'utf8')) as LegacyMigrationScope[];
    const converted = convertLegacyCatalog(source, mapping);
    expect(converted.catalogs).toHaveLength(16);
    for (const scope of converted.catalogs) {
      // Migration preserves the old profile; later factory refreshes must not rewrite its choices.
      const expected = mapping.find(m => m.scope.provider === scope.provider && m.scope.backend === scope.backend)!;
      expect(scope.models.map(m => [m.id, m.label, m.execution])).toEqual(expected.entries.map(({ model: m }) => [m.id, m.label, { ...m.execution, fixed_controls: m.execution.fixed_controls ?? {} }]));
    }
    const changed = JSON.parse(source); changed.catalogs[0].models[0].name = 'unknown';
    expect(() => convertLegacyCatalog(JSON.stringify(changed), mapping)).toThrow(/Unresolved model/);
  });

  it('checks the previous digest, backs up, replaces atomically, and rejects invalid input', ({ onTestFinished }) => {
    const root = mkdtempSync(join(tmpdir(), 'cats-patch-apply-'));
    onTestFinished(() => cleanupTempDirWithRetries(root));
    const paths = { packageRoot, runtimeRoot: root }; const candidate = JSON.stringify({ schema_version: 2, catalogs: [] });
    const preview = previewCatalogPatch(paths, candidate);
    expect(preview.expectedDigest).toBeNull();
    expect(applyCatalogPatch(paths, candidate, null).backupPath).toBeNull();
    const before = previewCatalogPatch(paths, candidate);
    expect(() => applyCatalogPatch(paths, candidate, null)).toThrow(/changed/);
    const result = applyCatalogPatch(paths, candidate, before.expectedDigest);
    expect(readFileSync(result.backupPath!, 'utf8')).toBe(candidate);
    expect(() => applyCatalogPatch(paths, '{}', before.expectedDigest)).toThrow();
    expect(readFileSync(join(root, 'config', 'curated-model-catalogs.yaml'), 'utf8')).toBe(candidate);
  });
});
