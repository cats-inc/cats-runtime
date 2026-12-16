import { appendFileSync, mkdirSync, mkdtempSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { cleanupTempDirWithRetries } from '../../../../tests/tempCleanup.js';
import { CursorSessionWatch } from './CursorSessionWatch.js';

describe('Cursor session changes', () => {
  it('observes first use, coalesces writes, and reattaches when a store is replaced', async () => {
    const home = mkdtempSync(join(tmpdir(), 'cats-watch-cursor-'));
    const chats = join(home, '.cursor', 'chats');
    const projects = join(home, '.cursor', 'projects');
    const store = join(chats, 'workspace', 'first');
    const transcripts = join(projects, 'workspace', 'agent-transcripts', 'second');
    const watch = new CursorSessionWatch('~/.cursor/chats', home);
    try {
      expect(watch.takeChanges(true)).toBeUndefined();
      mkdirSync(store, { recursive: true });
      mkdirSync(transcripts, { recursive: true });
      const db = join(store, 'store.db');
      const log = join(transcripts, 'second.jsonl');
      writeFileSync(db, 'data');
      writeFileSync(log, '{}');
      expect(watch.takeChanges(false)).toBe('all');
      expect(watch.takeChanges(false)).toBeUndefined();
      for (const [path, id] of [[db, 'first'], [log, 'second']]) {
        appendFileSync(path, '1');
        appendFileSync(path, '2');
        await vi.waitFor(() => {
          // Some platforms report modifications as renames, requiring reconciliation.
          const changed = watch.takeChanges(false);
          expect(changed === 'all' || changed?.includes(id)).toBe(true);
        }, { timeout: 2_000 });
      }
      renameSync(chats, chats + '-old');
      mkdirSync(chats, { recursive: true });
      expect(watch.takeChanges(false)).toBe('all');
      mkdirSync(join(chats, 'next'), { recursive: true });
      await vi.waitFor(() => expect(watch.takeChanges(false)).toBe('all'), { timeout: 2_000 });
    } finally {
      watch.close();
      cleanupTempDirWithRetries(home);
    }
  });
});
