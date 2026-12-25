// Keep this Node test out of Vitest's *.test.* auto-discovery.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { projectClaudeModelCatalog } from '../scripts/project-claude-model-catalog.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '../scripts/project-claude-model-catalog.mjs');

// Synthetic catalog in the shape Claude Code 2.1.358 writes; the saved selection must not survive.
const CACHE = {
  version: 2,
  fetchedAt: 1767225600000,
  staleAt: 1767229200000,
  catalog: {
    surface: 'cc',
    config: {
      id: 'cc',
      models: [
        {
          id: 'ex-big-2', name: 'Big 2', description: 'Synthetic', section: 'main',
          thinking: { type: 'effort', effort_options: [{ id: 'low', name: 'Low' }, { id: 'xhigh', name: 'Extra' }] },
          runtime: { max_input_tokens: 1000, max_output_tokens: 100, default_effort: 'low' },
        },
        { id: 'ex-mini-1', name: 'Mini 1', section: 'deprecated', disabled: true, thinking: { type: 'none' }, runtime: {} },
      ],
      provider_alias_targets: { big: { default: 'ex-big-2', per_provider: { gateway: 'ex-big-1' } }, none: {} },
    },
    state: { model: 'private-saved-model', thinking: { type: 'effort', effort: 'private-effort' } },
  },
};

test('projects public fields in catalog order and drops the saved selection', () => {
  const projection = projectClaudeModelCatalog(CACHE, { observedOn: '2026-01-03', cliVersion: '9.9.9' });
  assert.equal(projection.fetchedAt, '2026-01-01T00:00:00.000Z');
  assert.deepEqual(projection.aliases, { big: 'ex-big-2' });
  assert.deepEqual(JSON.parse(JSON.stringify(projection.models)), [
    {
      id: 'ex-big-2', name: 'Big 2', description: 'Synthetic', section: 'main', efforts: ['low', 'xhigh'],
      rawDefaultEffort: 'low', maxInputTokens: 1000, maxOutputTokens: 100,
    },
    { id: 'ex-mini-1', name: 'Mini 1', section: 'deprecated', disabled: true },
  ]);
  assert.equal(JSON.stringify(projection).includes('private-'), false);
});

test('rejects a document that is not a Claude Code model catalog', () => {
  assert.throws(() => projectClaudeModelCatalog({ models: [] }), /catalog\.config\.models is missing/);
  assert.throws(() => projectClaudeModelCatalog({ catalog: { config: { models: [{ name: 'x' }] } } }), /has no id/);
});

test('CLI writes the projection without the cache file name', () => {
  const dir = mkdtempSync(join(tmpdir(), 'claude-catalog-test-'));
  try {
    const cachePath = join(dir, 'private-account-cc.json');
    const outputPath = join(dir, 'projection.json');
    writeFileSync(cachePath, JSON.stringify(CACHE));
    const result = spawnSync(process.execPath, [SCRIPT, '--cache', cachePath, '--observed-on', '2026-01-03', '--output', outputPath], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const written = readFileSync(outputPath, 'utf8');
    assert.equal(JSON.parse(written).models.length, 2);
    assert.equal(written.includes('private-account'), false);
    assert.equal(spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' }).status, 1);
    const missing = spawnSync(process.execPath, [SCRIPT, '--cache', join(dir, 'private-other-cc.json')], { encoding: 'utf8' });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /could not be read \(ENOENT\)/);
    assert.equal(missing.stderr.includes('private-other'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
