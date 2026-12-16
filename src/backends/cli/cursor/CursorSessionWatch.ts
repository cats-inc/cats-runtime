import { statSync, watch, type FSWatcher } from 'node:fs';
import { dirname, join } from 'node:path';
import { resolveHostFilesystemPath } from '../hostPaths.js';

interface Root {
  path: string;
  identity?: string;
  watcher?: FSWatcher;
}

/**
 * Coalesce events until the next discovery tick. Missing stores are common
 * before the first chat. The periodic full listing also repairs dropped events.
 */
export class CursorSessionWatch {
  private readonly chats: Root;
  private readonly projects: Root;
  private readonly changed = new Set<string>();
  private full = false;

  constructor(chatsDir: string, homeDir?: string) {
    const path = resolveHostFilesystemPath(chatsDir, { homeDir });
    this.chats = { path };
    this.projects = { path: join(dirname(path), 'projects') };
  }

  takeChanges(reconcile: boolean): 'all' | string[] | undefined {
    this.attach(this.chats, reconcile);
    this.attach(this.projects, reconcile);
    const changes = this.full ? 'all' : this.changed.size ? [...this.changed] : undefined;
    this.changed.clear();
    this.full = false;
    return changes;
  }

  close(): void {
    this.chats.watcher?.close();
    this.projects.watcher?.close();
  }

  private attach(root: Root, reconcile: boolean): void {
    let stat;
    try {
      stat = statSync(root.path, { throwIfNoEntry: false });
    } catch {
      return; // A temporarily inaccessible root must not stop the other scans.
    }
    const identity = stat?.isDirectory() ? [stat.dev, stat.ino].join(':') : undefined;
    const replaced = root.identity !== identity;
    if (replaced) {
      this.full = true;
      root.watcher?.close();
      root.watcher = undefined;
      root.identity = identity;
    }
    if (!identity || root.watcher || (!replaced && !reconcile)) return;
    try {
      const watcher = watch(root.path, { recursive: true, persistent: false }, (event, file) => {
        if (!file) {
          this.full = true;
          return;
        }
        const parts = file.split(/[\\/]/);
        const name = parts.at(-1);
        if (root === this.chats && name === 'store.db-shm') return;
        if (root === this.projects && parts.length > 1
          && parts[1] !== 'agent-transcripts' && parts[1] !== 'worker.log') return;

        // Path changes can remove a session. Only an authoritative listing may prune.
        if (event === 'rename') {
          this.full = true;
          return;
        }
        let id: string | undefined;
        if (root === this.chats && parts.length === 3 && /^store\.db(-wal|-journal)?$/.test(name || '')) {
          id = parts[1];
        } else if (root === this.projects && parts[1] === 'agent-transcripts') {
          id = parts.length === 3 ? parts[2].replace(/\.jsonl$/, '') : parts[2];
        }
        if (id && id.length <= 128 && this.changed.size < 32) this.changed.add(id);
        else this.full = true;
      });
      root.watcher = watcher;
      watcher.on('error', () => {
        watcher.close();
        if (root.watcher === watcher) root.watcher = undefined;
      });
    } catch {
      // Watching may be unsupported. Keep the periodic reconciliation running.
    }
  }
}
