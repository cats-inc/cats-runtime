import { spawn } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import { extname, isAbsolute, join, resolve as resolvePath } from 'node:path';
import type { ProviderRuntimeConfig } from '../../backends/cli/config.js';
import {
  buildProcessSpawnConfig,
  createRuntimeAdapter,
  quoteForBash,
} from '../../backends/cli/runtime/runtime.js';
import { resolveWindowsNpmShim } from '../../backends/cli/runtime/windowsNodeShim.js';
import { expandNativeEnvPath } from './pathUtils.js';

const DEFAULT_CHECK_TIMEOUT_MS = 3_000;
const FORCE_KILL_GRACE_MS = 500;

export interface RuntimeCheckCommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
  error?: string;
}

export interface SpawnedCommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  shell?: boolean | string;
  windowsVerbatimArguments?: boolean;
  windowsHide?: boolean;
  stdio?: ['ignore', 'pipe', 'pipe'];
  timeoutMs: number;
}

export interface RuntimeCommandLookupResult {
  available: boolean;
  resolvedPath?: string;
  timedOut: boolean;
  error?: string;
}

export interface RuntimePathCheckResult {
  exists: boolean;
  timedOut: boolean;
  error?: string;
}

export interface RuntimeNpmPackageCheckResult {
  exists: boolean;
  /** Installed version reported by npm, when the package is present. */
  version?: string;
  timedOut: boolean;
  error?: string;
}

export interface RuntimeValueCheckResult {
  value?: string;
  timedOut: boolean;
  error?: string;
}

export interface ProviderInstallCheckRunner {
  lookupCommand(
    command: string,
    runtime: ProviderRuntimeConfig,
    timeoutMs?: number,
  ): Promise<RuntimeCommandLookupResult>;
  checkPath(
    pathValue: string,
    runtime: ProviderRuntimeConfig,
    timeoutMs?: number,
  ): Promise<RuntimePathCheckResult>;
  checkNpmPackage(
    packageName: string,
    runtime: ProviderRuntimeConfig,
    timeoutMs?: number,
  ): Promise<RuntimeNpmPackageCheckResult>;
  checkShellRcEntry(
    shellRcPath: string,
    entry: string,
    runtime: ProviderRuntimeConfig,
    timeoutMs?: number,
  ): Promise<RuntimePathCheckResult>;
  getNpmPrefix(
    runtime: ProviderRuntimeConfig,
    timeoutMs?: number,
  ): Promise<RuntimeValueCheckResult>;
}

function hasPathSeparator(value: string): boolean {
  return value.includes('/') || value.includes('\\');
}

function isHomeRelativePath(pathValue: string): boolean {
  return pathValue.startsWith('~/') || pathValue.startsWith('~\\');
}

function resolveHomePath(pathValue: string): string {
  const expanded = expandNativeEnvPath(pathValue);
  if (!isHomeRelativePath(pathValue)) {
    return expanded;
  }

  const home = process.env.HOME || process.env.USERPROFILE || '';
  if (!home) {
    return expanded;
  }
  return `${home}${expanded.slice(1)}`;
}

function quotePathForRuntimeShell(pathValue: string): string {
  if (isHomeRelativePath(pathValue)) {
    return `"$HOME/${pathValue.slice(2).replace(/[\\"]/g, (value) => value === '\\' ? '/' : '\\"')}"`;
  }

  return quoteForBash(pathValue);
}

async function runCommand(
  command: string,
  args: string[],
  timeoutMs: number,
): Promise<RuntimeCheckCommandResult> {
  if (process.platform === 'win32' && command === 'npm') {
    return runWindowsNpmInspection(args, timeoutMs);
  }
  return runSpawnedCommand(command, args, {
    timeoutMs,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    shell: false,
  });
}

async function runWindowsNpmInspection(
  args: string[],
  timeoutMs: number,
): Promise<RuntimeCheckCommandResult> {
  const startedAt = Date.now();
  const commandPath = buildProcessSpawnConfig({
    path: 'npm', runner: 'direct', runtime: { mode: 'native' },
  }, 'npm', [], process.cwd()).command;
  if (['.exe', '.com'].includes(extname(commandPath).toLowerCase())) {
    return runCommand(commandPath, args, timeoutMs);
  }
  const target = resolveWindowsNpmShim(commandPath);
  if (!target) {
    return {
      exitCode: null, stdout: '', stderr: '', timedOut: false,
      durationMs: Date.now() - startedAt,
      error: 'Cannot inspect the Windows npm launcher without starting a shell.',
    };
  }
  let script = target.args[0]!;
  if (target.prefixScript) {
    const prefixResult = await runCommand(target.command, [target.prefixScript], timeoutMs);
    if (prefixResult.timedOut || prefixResult.error) return prefixResult;
    const prefix = prefixResult.stdout.trim().split(/\r?\n/).at(-1);
    if (prefixResult.exitCode === 0 && prefix && isAbsolute(prefix)) {
      const override = join(prefix, 'node_modules', 'npm', 'bin', 'npm-cli.js');
      try {
        await access(override);
        script = override;
      } catch {
        // npm.cmd retains its bundled CLI when the global override is absent.
      }
    }
  }
  const remainingMs = timeoutMs - (Date.now() - startedAt);
  if (remainingMs <= 0) {
    return {
      exitCode: null, stdout: '', stderr: '', timedOut: true,
      durationMs: Date.now() - startedAt, error: `Timed out after ${timeoutMs}ms`,
    };
  }
  const result = await runCommand(target.command, [script, ...args], remainingMs);
  return { ...result, durationMs: Date.now() - startedAt };
}

export async function runSpawnedCommand(
  command: string,
  args: string[],
  options: SpawnedCommandOptions,
): Promise<RuntimeCheckCommandResult> {
  return new Promise((resolveCommand) => {
    const startedAt = Date.now();
    const child = spawn(command, args, {
      ...options,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let timeoutError: string | undefined;
    let forceKillTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = (result: Omit<RuntimeCheckCommandResult, 'durationMs'>) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (forceKillTimer) {
        clearTimeout(forceKillTimer);
        forceKillTimer = null;
      }
      resolveCommand({
        ...result,
        durationMs: Date.now() - startedAt,
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      timeoutError = `Timed out after ${options.timeoutMs}ms`;
      try {
        child.kill();
      } catch {
        // Ignore kill failures and allow the close/error path to settle.
      }
      forceKillTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore force-kill failures and allow the close/error path to settle.
        }
      }, FORCE_KILL_GRACE_MS);
    }, options.timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.once('error', (error) => {
      finish({
        exitCode: null,
        stdout,
        stderr,
        timedOut,
        error: error.message,
      });
    });
    child.once('close', (exitCode) => {
      finish({
        exitCode,
        stdout,
        stderr,
        timedOut,
        ...(timedOut && timeoutError ? { error: timeoutError } : {}),
      });
    });
  });
}

async function runShellCommand(
  runtime: ProviderRuntimeConfig,
  script: string,
  timeoutMs: number,
): Promise<RuntimeCheckCommandResult> {
  const invocation = createRuntimeAdapter(runtime).buildShellInvocation(script);
  return runCommand(invocation.command, invocation.args, timeoutMs);
}

// Native checks started together see the same global installation. Group only
// requests with identical deadlines, and never reuse a result across scans.
const nativeNpmChecks = new Map<number, { names: Set<string>; result: Promise<RuntimeCheckCommandResult> }>();

function queueNativeNpmCheck(packageName: string, timeoutMs: number) {
  let batch = nativeNpmChecks.get(timeoutMs);
  if (!batch) {
    const names = new Set<string>();
    const result = Promise.resolve().then(() => {
      nativeNpmChecks.delete(timeoutMs);
      return runCommand('npm', ['list', '-g', ...names, '--depth=0', '--json'], timeoutMs);
    });
    batch = { names, result };
    nativeNpmChecks.set(timeoutMs, batch);
  }
  batch.names.add(packageName);
  return batch.result;
}

// npm may omit a missing package or mark it as missing, and still exit 0
// when another package in the same query is installed.
function parseNpmGlobalPackage(
  stdout: string,
  packageName: string,
): { version?: string } | undefined {
  const payload = stdout.trim();
  if (!payload) {
    return undefined;
  }

  let parsed: {
    dependencies?: Record<string, { version?: unknown; missing?: unknown } | undefined>;
  };
  try {
    parsed = JSON.parse(payload);
  } catch {
    return undefined;
  }

  const entry = parsed?.dependencies?.[packageName];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry) || entry.missing === true) {
    return undefined;
  }
  return { version: typeof entry.version === 'string' ? entry.version.trim() || undefined : undefined };
}

export const defaultProviderInstallCheckRunner: ProviderInstallCheckRunner = {
  async lookupCommand(
    command: string,
    runtime: ProviderRuntimeConfig,
    timeoutMs = DEFAULT_CHECK_TIMEOUT_MS,
  ): Promise<RuntimeCommandLookupResult> {
    if (!command.trim()) {
      return {
        available: false,
        timedOut: false,
      };
    }

    // Use the same non-executing path resolution as real launches, including
    // npm directories and installer paths absent from a GUI host's stale PATH.
    const resolvedCommand = runtime.mode === 'native'
      ? buildProcessSpawnConfig({ path: command, runner: 'direct', runtime },
          command, [], process.cwd()).command
      : command;
    if (runtime.mode === 'native' && (isAbsolute(resolvedCommand) || hasPathSeparator(resolvedCommand))) {
      const resolvedPath = isAbsolute(resolvedCommand)
        ? resolveHomePath(resolvedCommand)
        : resolvePath(resolveHomePath(resolvedCommand));
      try {
        await access(resolvedPath);
        return {
          available: true,
          resolvedPath,
          timedOut: false,
        };
      } catch {
        return {
          available: false,
          resolvedPath,
          timedOut: false,
        };
      }
    }

    const result = runtime.mode === 'native'
      ? await runCommand(
        process.platform === 'win32' ? 'where.exe' : 'which',
        [command],
        timeoutMs,
      )
      : await runShellCommand(
        runtime,
        `command -v ${quoteForBash(command)}`,
        timeoutMs,
      );
    const resolvedPath = result.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean);

    return {
      available: result.exitCode === 0 && Boolean(resolvedPath),
      resolvedPath,
      timedOut: result.timedOut,
      error: result.error,
    };
  },

  async checkPath(
    pathValue: string,
    runtime: ProviderRuntimeConfig,
    timeoutMs = DEFAULT_CHECK_TIMEOUT_MS,
  ): Promise<RuntimePathCheckResult> {
    if (!pathValue.trim()) {
      return {
        exists: false,
        timedOut: false,
      };
    }

    if (runtime.mode === 'native') {
      const resolvedPath = isAbsolute(pathValue)
        ? resolveHomePath(pathValue)
        : resolvePath(resolveHomePath(pathValue));
      try {
        await access(resolvedPath);
        return {
          exists: true,
          timedOut: false,
        };
      } catch {
        return {
          exists: false,
          timedOut: false,
        };
      }
    }

    const script = `test -x ${quotePathForRuntimeShell(pathValue)} && printf ok`;
    const result = await runShellCommand(runtime, script, timeoutMs);
    return {
      exists: result.exitCode === 0 && result.stdout.includes('ok'),
      timedOut: result.timedOut,
      error: result.error,
    };
  },

  async checkNpmPackage(
    packageName: string,
    runtime: ProviderRuntimeConfig,
    timeoutMs = DEFAULT_CHECK_TIMEOUT_MS,
  ): Promise<RuntimeNpmPackageCheckResult> {
    if (!packageName.trim()) {
      return {
        exists: false,
        timedOut: false,
      };
    }

    const result = runtime.mode === 'native'
      ? await queueNativeNpmCheck(packageName, timeoutMs)
      : await runShellCommand(
        runtime,
        `npm list -g ${quoteForBash(packageName)} --depth=0 --json`,
        timeoutMs,
      );

    const entry = result.timedOut || result.error || result.exitCode === null
      ? undefined : parseNpmGlobalPackage(result.stdout, packageName);
    return {
      exists: runtime.mode === 'native' ? Boolean(entry) : result.exitCode === 0 || Boolean(entry?.version),
      version: entry?.version,
      timedOut: result.timedOut,
      error: result.error,
    };
  },

  async checkShellRcEntry(
    shellRcPath: string,
    entry: string,
    runtime: ProviderRuntimeConfig,
    timeoutMs = DEFAULT_CHECK_TIMEOUT_MS,
  ): Promise<RuntimePathCheckResult> {
    if (!shellRcPath.trim() || !entry.trim()) {
      return {
        exists: false,
        timedOut: false,
      };
    }

    if (runtime.mode === 'native') {
      const resolvedPath = isAbsolute(shellRcPath)
        ? resolveHomePath(shellRcPath)
        : resolvePath(resolveHomePath(shellRcPath));

      try {
        const content = await readFile(resolvedPath, 'utf8');
        return {
          exists: content.includes(entry),
          timedOut: false,
        };
      } catch (error) {
        return {
          exists: false,
          timedOut: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }

    const result = await runShellCommand(
      runtime,
      `grep -q ${quoteForBash(entry)} ${quotePathForRuntimeShell(shellRcPath)} && printf ok`,
      timeoutMs,
    );
    return {
      exists: result.exitCode === 0 && result.stdout.includes('ok'),
      timedOut: result.timedOut,
      error: result.error,
    };
  },

  async getNpmPrefix(
    runtime: ProviderRuntimeConfig,
    timeoutMs = DEFAULT_CHECK_TIMEOUT_MS,
  ): Promise<RuntimeValueCheckResult> {
    const result = runtime.mode === 'native'
      ? await runCommand('npm', ['config', 'get', 'prefix'], timeoutMs)
      : await runShellCommand(runtime, 'npm config get prefix', timeoutMs);

    return {
      value: result.exitCode === 0
        ? result.stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean)
        : undefined,
      timedOut: result.timedOut,
      error: result.error,
    };
  },
};
