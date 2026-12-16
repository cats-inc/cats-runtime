import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  CursorNativeSessionService,
} from './CursorNativeSessionService.js';
import { createRuntimeAdapter } from '../runtime/runtime.js';

const realPythonRunner = async (
  command: string,
  args: string[],
  options?: { cwd?: string; shell?: boolean },
): Promise<{ code: number; stdout: string; stderr: string }> => {
  const result = spawnSync(command, args, {
    cwd: options?.cwd,
    shell: options?.shell,
    encoding: 'utf8',
  });
  return {
    code: result.status ?? -1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
};

describe('CursorNativeSessionService', () => {
  it('normalizes Windows workspaces to WSL mount paths when using WSL runtime', () => {
    const service = new CursorNativeSessionService({
      command: 'cursor-agent',
      chatsDir: '~/.cursor/chats',
      runtime: createRuntimeAdapter({
        mode: 'wsl',
        distro: 'Ubuntu',
      }),
      runner: async () => ({ code: 0, stdout: '', stderr: '' }),
    });

    expect(service.normalizeWorkspace('C:\\Users\\tester\\Source\\repo'))
      .toBe('/mnt/c/Users/tester/Source/repo');
  });

  it('keeps POSIX workspaces unchanged when using native runtime', () => {
    const service = new CursorNativeSessionService({
      command: 'cursor-agent',
      chatsDir: '~/.cursor/chats',
      runtime: createRuntimeAdapter({
        mode: 'native',
      }),
      runner: async () => ({ code: 0, stdout: '', stderr: '' }),
    });

    expect(service.normalizeWorkspace('/Users/test/project')).toBe('/Users/test/project');
  });

  it('normalizes Windows native workspaces back to backslash paths for Cursor storage lookups', () => {
    if (process.platform !== 'win32') {
      return;
    }

    const service = new CursorNativeSessionService({
      command: 'cursor-agent',
      chatsDir: '~/.cursor/chats',
      runtime: createRuntimeAdapter({
        mode: 'native',
      }),
      runner: async () => ({ code: 0, stdout: '', stderr: '' }),
    });

    expect(service.normalizeWorkspace('C:/Users/tester/Source/repo'))
      .toBe('C:\\Users\\tester\\Source\\repo');
  });

  it('lists globally discovered Cursor sessions without rewriting native macOS/Linux paths', async () => {
    const runner = vi.fn(async () => ({
      code: 0,
      stdout: JSON.stringify([
        {
          sessionId: 'cursor-1',
          workspacePath: '/Users/tester/Source/Fixtures/beta-project',
          summary: 'Global Cursor Session',
          messageCount: 2,
          lastActivity: '2026-03-09T00:00:00Z',
          model: 'gpt-5.3-codex-xhigh',
        },
      ]),
      stderr: '',
    }));
    const service = new CursorNativeSessionService({
      command: 'cursor-agent',
      chatsDir: '~/.cursor/chats',
      runtime: createRuntimeAdapter({
        mode: 'native',
      }),
      runner,
    });

    const sessions = await service.listAllSessions();

    expect(sessions).toEqual([
      {
        providerSessionId: 'cursor-1',
        cwd: '/Users/tester/Source/Fixtures/beta-project',
        summary: 'Global Cursor Session',
        messageCount: 2,
        lastActivity: '2026-03-09T00:00:00Z',
        model: 'gpt-5.3-codex-xhigh',
      },
    ]);
  });

  it('filters workspace sessions from the global discovery result when using WSL runtime', async () => {
    const runner = vi.fn(async () => ({
      code: 0,
      stdout: JSON.stringify([
        {
          sessionId: 'cursor-1',
          workspacePath: '/mnt/c/Users/tester/Source/Fixtures/beta-project',
          summary: 'Storyteller Session',
          messageCount: 2,
        },
        {
          sessionId: 'cursor-2',
          workspacePath: '/mnt/c/Users/tester/Source/Fixtures/alpha-project',
          summary: 'Runtime Session',
          messageCount: 1,
        },
      ]),
      stderr: '',
    }));
    const service = new CursorNativeSessionService({
      command: 'cursor-agent',
      chatsDir: '~/.cursor/chats',
      runtime: createRuntimeAdapter({
        mode: 'wsl',
        distro: 'Ubuntu',
      }),
      runner,
    });

    const sessions = await service.listSessions('C:/Users/tester/Source/Fixtures/beta-project');

    expect(sessions).toEqual([
      {
        providerSessionId: 'cursor-1',
        cwd: 'C:/Users/tester/Source/Fixtures/beta-project',
        summary: 'Storyteller Session',
        messageCount: 2,
        lastActivity: undefined,
        model: undefined,
      },
    ]);
  });

  it('uses a native temp Python file and keeps the immutable SQLite fallback logic', async () => {
    let executedCommand = '';
    let executedArgs: string[] = [];
    let executedShell = false;
    let capturedScript = '';
    const service = new CursorNativeSessionService({
      command: 'cursor-agent',
      chatsDir: '~/.cursor/chats',
      runtime: {
        mode: 'native',
        toRuntimePath: (path) => path,
        toHostPath: (path) => path,
        buildShellInvocation: () => ({ command: 'bash', args: ['-lc', 'ignored'] }),
      },
      runner: vi.fn(async (command, args, options) => {
        if (process.platform === 'win32' && args[0] === '-c') {
          return {
            code: 0,
            stdout: 'C:\\Python312\\python.exe\n',
            stderr: '',
          };
        }
        executedCommand = command;
        executedArgs = args;
        executedShell = Boolean(options?.shell);
        capturedScript = readFileSync(args[0]!, 'utf8');
        return { code: 0, stdout: JSON.stringify([]), stderr: '' };
      }),
    });

    await service.listAllSessions();

    expect(executedCommand).toMatch(/python(?:3)?(?:\.exe)?$/i);
    expect(executedArgs[0]).toMatch(/script\.py$/);
    expect(executedShell).toBe(false);
    expect(capturedScript).toContain('mode=ro&immutable=1');
  });

  it('keeps the native temp Python file in place until the runner completes', async () => {
    let scriptPath = '';
    const service = new CursorNativeSessionService({
      command: 'cursor-agent',
      chatsDir: '~/.cursor/chats',
      runtime: {
        mode: 'native',
        toRuntimePath: (path) => path,
        toHostPath: (path) => path,
        buildShellInvocation: () => ({ command: 'bash', args: ['-lc', 'ignored'] }),
      },
      runner: vi.fn(async (command, args, options) => {
        if (process.platform === 'win32' && args[0] === '-c') {
          return {
            code: 0,
            stdout: 'C:\\Python312\\python.exe\n',
            stderr: '',
          };
        }

        scriptPath = args[0]!;
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(existsSync(scriptPath)).toBe(true);
        return { code: 0, stdout: JSON.stringify([]), stderr: '' };
      }),
    });

    await service.listAllSessions();
    expect(scriptPath).toMatch(/script\.py$/);
    expect(existsSync(scriptPath)).toBe(false);
  });

  it('creates native Cursor sessions by executing create-chat inside the workspace cwd', async () => {
    const runner = vi.fn(async (command, args, options) => {
      if (command === 'cursor-agent.cmd' || command === 'cursor-agent') {
        return {
          code: 0,
          stdout: 'cursor-session-123\n',
          stderr: '',
        };
      }

      return {
        code: 0,
        stdout: JSON.stringify([
          {
            sessionId: 'cursor-session-123',
            workspacePath: 'C:/repo',
            summary: 'Native Cursor Session',
            messageCount: 0,
          },
        ]),
        stderr: '',
      };
    });
    const service = new CursorNativeSessionService({
      command: process.platform === 'win32' ? 'cursor-agent.cmd' : 'cursor-agent',
      chatsDir: '~/.cursor/chats',
      runtime: createRuntimeAdapter({
        mode: 'native',
      }),
      runner,
    });

    const session = await service.createSession('C:/repo');

    expect(session).toEqual({
      providerSessionId: 'cursor-session-123',
      cwd: 'C:/repo',
      summary: 'Native Cursor Session',
      messageCount: 0,
      lastActivity: undefined,
      model: undefined,
    });
    expect(runner).toHaveBeenNthCalledWith(
      1,
      process.platform === 'win32' ? 'cursor-agent.cmd' : 'cursor-agent',
      ['create-chat'],
      expect.objectContaining({
        cwd: process.platform === 'win32' ? 'C:\\repo' : 'C:/repo',
        ...(process.platform === 'win32' ? { shell: true } : {}),
      }),
    );
  });

  it('resolves Windows Cursor shim commands before creating a native session', async () => {
    if (process.platform !== 'win32') {
      return;
    }

    const originalPath = process.env.PATH;
    const tempDir = mkdtempSync(join(tmpdir(), 'cursor-native-shim-'));
    const shimPath = join(tempDir, 'cursor-agent.cmd');
    writeFileSync(shimPath, '@echo off\r\n', 'utf8');
    process.env.PATH = `${tempDir};${originalPath || ''}`;

    const runner = vi.fn(async (command) => {
      if (command === shimPath) {
        return {
          code: 0,
          stdout: 'cursor-session-456\n',
          stderr: '',
        };
      }

      return {
        code: 0,
        stdout: JSON.stringify([
          {
            sessionId: 'cursor-session-456',
            workspacePath: 'C:/repo',
            summary: 'Resolved Cursor Session',
            messageCount: 0,
          },
        ]),
        stderr: '',
      };
    });
    const service = new CursorNativeSessionService({
      command: 'cursor-agent',
      chatsDir: '~/.cursor/chats',
      runtime: createRuntimeAdapter({
        mode: 'native',
      }),
      runner,
    });

    try {
      const session = await service.createSession('C:/repo');

      expect(session).toEqual({
        providerSessionId: 'cursor-session-456',
        cwd: 'C:/repo',
        summary: 'Resolved Cursor Session',
        messageCount: 0,
        lastActivity: undefined,
        model: undefined,
      });
      expect(runner).toHaveBeenNthCalledWith(
        1,
        shimPath,
        ['create-chat'],
        expect.objectContaining({
          cwd: 'C:\\repo',
          shell: true,
        }),
      );
    } finally {
      process.env.PATH = originalPath;
    }
  });

  it('skips WSL discovery when startIfNeeded is false and the distro is stopped', async () => {
    const runner = vi.fn(async () => ({
      code: 0,
      stdout: JSON.stringify([
        {
          sessionId: 'cursor-1',
          workspacePath: '/mnt/c/Users/tester/Source/Fixtures/beta-project',
          summary: 'Storyteller Session',
          messageCount: 2,
        },
      ]),
      stderr: '',
    }));
    const service = new CursorNativeSessionService({
      command: 'cursor-agent',
      chatsDir: '~/.cursor/chats',
      runtime: createRuntimeAdapter({
        mode: 'wsl',
        distro: 'Ubuntu',
      }),
      runner,
      wslInspector: vi.fn(async () => false),
    });

    await expect(service.listAllSessions({ startIfNeeded: false })).resolves.toEqual([]);
    expect(runner).not.toHaveBeenCalled();
  });

  it('discovers nested transcript sessions from newer Cursor project layouts', async () => {
    const runtimeRoot = mkdtempSync(join(tmpdir(), 'cursor-native-transcripts-'));
    const chatsDir = join(runtimeRoot, 'chats');
    const projectDir = join(runtimeRoot, 'projects', 'project-a');
    const transcriptDir = join(projectDir, 'agent-transcripts', 'cursor-nested');
    const workspace = process.platform === 'win32' ? 'C:\\repo' : '/tmp/repo';
    const expectedCwd = process.platform === 'win32' ? 'C:/repo' : workspace;

    mkdirSync(transcriptDir, { recursive: true });
    writeFileSync(
      join(projectDir, 'worker.log'),
      `[info] Getting tree structure for workspacePath=${workspace}\n`,
      'utf8',
    );
    writeFileSync(
      join(transcriptDir, 'cursor-nested.jsonl'),
      `${JSON.stringify({ message: { role: 'user', content: 'hello nested transcript' } })}\n`,
      'utf8',
    );

    const service = new CursorNativeSessionService({
      command: 'cursor-agent',
      chatsDir,
      runtime: createRuntimeAdapter({
        mode: 'native',
      }),
      runner: realPythonRunner,
    });

    try {
      await expect(service.listAllSessions()).resolves.toEqual([
        {
          providerSessionId: 'cursor-nested',
          cwd: expectedCwd,
          summary: 'hello nested transcript',
          messageCount: 1,
          lastActivity: expect.any(String),
          model: null,
        },
      ]);
      writeFileSync(join(projectDir, 'agent-transcripts', 'other.jsonl'),
        '{"message":{"role":"user","content":"another session"}}\n');
      expect(await service.listAllSessions()).toHaveLength(2);
      expect(await service.listAllSessions({ sessionIds: ['cursor-nested'] })).toEqual([
        expect.objectContaining({ providerSessionId: 'cursor-nested' }),
      ]);
      expect(await service.listAllSessions({ sessionIds: ['missing'] })).toEqual([]);
    } finally {
      rmSync(runtimeRoot, { recursive: true, force: true });
    }
  });

  it('deletes Windows-native Cursor store directories even when the caller passes a slash-normalized cwd', async () => {
    if (process.platform !== 'win32') {
      return;
    }

    const runtimeRoot = mkdtempSync(join(tmpdir(), 'cursor-native-delete-store-'));
    const chatsDir = join(runtimeRoot, 'chats');
    const workspace = 'C:\\repo';
    const sessionId = 'cursor-store-delete';
    const hash = createWindowsWorkspaceHash(workspace);
    const sessionDir = join(chatsDir, hash, sessionId);

    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(join(sessionDir, 'store.db'), '', 'utf8');

    const service = new CursorNativeSessionService({
      command: 'cursor-agent',
      chatsDir,
      runtime: createRuntimeAdapter({
        mode: 'native',
      }),
      runner: realPythonRunner,
    });

    try {
      await expect(service.deleteSession('C:/repo', sessionId)).resolves.toBe(true);
      expect(existsSync(sessionDir)).toBe(false);
    } finally {
      rmSync(runtimeRoot, { recursive: true, force: true });
    }
  });

  it('deletes nested transcript files when no Cursor store directory remains', async () => {
    const runtimeRoot = mkdtempSync(join(tmpdir(), 'cursor-native-delete-transcript-'));
    const chatsDir = join(runtimeRoot, 'chats');
    const projectDir = join(runtimeRoot, 'projects', 'project-a');
    const sessionId = 'cursor-transcript-delete';
    const transcriptDir = join(projectDir, 'agent-transcripts', sessionId);
    const workspace = process.platform === 'win32' ? 'C:\\repo' : '/tmp/repo';
    const deleteCwd = process.platform === 'win32' ? 'C:/repo' : workspace;
    const transcriptPath = join(transcriptDir, `${sessionId}.jsonl`);

    mkdirSync(transcriptDir, { recursive: true });
    writeFileSync(
      join(projectDir, 'worker.log'),
      `[info] Getting tree structure for workspacePath=${workspace}\n`,
      'utf8',
    );
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({ message: { role: 'user', content: 'delete transcript fallback' } })}\n`,
      'utf8',
    );

    const service = new CursorNativeSessionService({
      command: 'cursor-agent',
      chatsDir,
      runtime: createRuntimeAdapter({
        mode: 'native',
      }),
      runner: realPythonRunner,
    });

    try {
      await expect(service.deleteSession(deleteCwd, sessionId)).resolves.toBe(true);
      expect(existsSync(transcriptPath)).toBe(false);
    } finally {
      rmSync(runtimeRoot, { recursive: true, force: true });
    }
  });
});

function createWindowsWorkspaceHash(workspace: string): string {
  return createHash('md5')
    .update(workspace, 'utf8')
    .digest('hex');
}
