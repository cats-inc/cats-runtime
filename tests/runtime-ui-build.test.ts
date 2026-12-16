import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { runInNewContext } from 'node:vm';

import { describe, expect, it, vi } from 'vitest';

const runtimeRoot = process.cwd();
const sourcePagesDir = join(runtimeRoot, 'src', 'http', 'ui', 'pages');
const publicDir = join(runtimeRoot, 'public');
const runtimePageFilenames = [
  'index.html',
  'playground.html',
  'provider-setup.html',
];

function readUtf8(path: string): string {
  return readFileSync(path, 'utf8');
}

function listDirtyPublicArtifacts(): string[] {
  const result = spawnSync(
    'git',
    [
      'diff',
      '--name-only',
      '--',
      ...runtimePageFilenames.map((filename) => `public/${filename}`),
    ],
    {
      cwd: runtimeRoot,
      encoding: 'utf8',
      windowsHide: true,
    },
  );

  if (result.status !== 0) {
    throw new Error(
      result.stderr
      || result.stdout
      || result.error?.message
      || 'git diff for runtime UI artifacts failed.',
    );
  }

  return result.stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

describe('runtime UI build artifacts', () => {
  it('renews discovery only for a visible dashboard and refreshes when shown again', async () => {
    const html = readUtf8(join(publicDir, 'index.html'));
    const start = html.indexOf('async function refreshSessions()');
    const end = html.indexOf('function normalizeCwdPath', start);
    const refresh = html.indexOf('function refreshVisibleDashboard()');
    const fetch = vi.fn(async () => ({ ok: true, json: async () => ({ sessions: [] }) }));
    const document = { hidden: true, addEventListener: vi.fn(), getElementById: () => ({}) };
    const setInterval = vi.fn();
    runInNewContext(html.slice(start, end) + html.slice(refresh, html.indexOf('</script>', refresh)), {
      API_BASE: '', document, headers: (extra: object) => extra, fetch, setInterval,
      currentSessionId: null, refreshDiscoveryStatus: vi.fn(), renderSessionList: vi.fn(),
    });
    const tick = setInterval.mock.calls[0][0];
    expect(document.addEventListener).toHaveBeenCalledWith('visibilitychange', tick);
    tick();
    expect(fetch).not.toHaveBeenCalled();
    document.hidden = false;
    tick();
    expect(fetch).toHaveBeenCalledWith('/sessions', { headers: { 'X-Cats-Dashboard': 'sessions-visible' } });
  });

  it('keeps emitted public html aligned with source pages after build', () => {
    for (const pageFilename of runtimePageFilenames) {
      expect(readUtf8(join(publicDir, pageFilename))).toBe(
        readUtf8(join(sourcePagesDir, pageFilename)),
      );
    }

    expect(listDirtyPublicArtifacts()).toEqual([]);
  });
});
