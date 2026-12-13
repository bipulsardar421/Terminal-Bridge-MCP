import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { AppConfig, ShellType } from '../config/index.js';
import { TerminalBridgeError } from '../utils/errors.js';

export interface ResolvedShell {
  shell: ShellType;
  command: string;
  args: string[];
  displayName: string;
}

export interface ShellAvailability {
  shell: ShellType;
  available: boolean;
  allowed: boolean;
  command: string;
  displayName: string;
}

const SHELL_SPECS: Record<
  ShellType,
  { executable: string; args: string[]; displayName: string; extraPaths?: () => string[] }
> = {
  powershell: {
    executable: 'powershell.exe',
    args: ['-NoLogo'],
    displayName: 'Windows PowerShell',
    extraPaths: () => [
      path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ],
  },
  pwsh: {
    executable: 'pwsh.exe',
    args: ['-NoLogo'],
    displayName: 'PowerShell 7',
    extraPaths: () => [
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'PowerShell', '7', 'pwsh.exe'),
      path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WindowsApps', 'pwsh.exe'),
    ],
  },
  cmd: {
    executable: 'cmd.exe',
    args: [],
    displayName: 'Command Prompt',
    extraPaths: () => [path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe')],
  },
  wsl: {
    executable: 'wsl.exe',
    args: [],
    displayName: 'Windows Subsystem for Linux',
    extraPaths: () => [path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wsl.exe')],
  },
};

function findExecutableOnWindows(executable: string, extraPaths: string[] = []): string | null {
  for (const candidate of extraPaths) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }

  try {
    const out = execFileSync('where.exe', [executable], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    const first = out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean);
    if (first && fs.existsSync(first)) {
      return first;
    }
  } catch {
    // Not found via where.exe
  }

  return null;
}

/**
 * Resolves a requested shell type into a concrete executable and argument list.
 */
export function resolveShell(shell: ShellType, config: AppConfig): ResolvedShell {
  if (!config.allowedShells.includes(shell)) {
    throw new TerminalBridgeError(
      'SHELL_NOT_ALLOWED',
      `Shell "${shell}" is not permitted by configuration. Allowed shells: ${config.allowedShells.join(', ')}.`,
      403,
      { shell, allowedShells: config.allowedShells },
    );
  }

  const spec = SHELL_SPECS[shell];
  if (process.platform === 'win32') {
    const found = findExecutableOnWindows(spec.executable, spec.extraPaths?.() ?? []);
    if (!found) {
      throw new TerminalBridgeError(
        'SHELL_NOT_AVAILABLE',
        `Shell executable "${spec.executable}" for "${shell}" was not found on this host.`,
        400,
        { shell, executable: spec.executable },
      );
    }
    return {
      shell,
      command: found,
      args: [...spec.args],
      displayName: spec.displayName,
    };
  }

  return {
    shell,
    command: spec.executable,
    args: [...spec.args],
    displayName: spec.displayName,
  };
}

/**
 * Probes all supported shells to report availability and policy allowance.
 */
export function probeAvailableShells(config: AppConfig): ShellAvailability[] {
  return (Object.keys(SHELL_SPECS) as ShellType[]).map((shell) => {
    const spec = SHELL_SPECS[shell];
    const allowed = config.allowedShells.includes(shell);
    const found =
      process.platform === 'win32'
        ? findExecutableOnWindows(spec.executable, spec.extraPaths?.() ?? [])
        : spec.executable;
    return {
      shell,
      available: Boolean(found),
      allowed,
      command: found ?? spec.executable,
      displayName: spec.displayName,
    };
  });
}

function isPathInsideRoot(targetPath: string, rootPath: string): boolean {
  const resolvedTarget = path.resolve(targetPath);
  const resolvedRoot = path.resolve(rootPath);
  const normTarget = process.platform === 'win32' ? resolvedTarget.toLowerCase() : resolvedTarget;
  const normRoot = process.platform === 'win32' ? resolvedRoot.toLowerCase() : resolvedRoot;
  const rel = path.relative(normRoot, normTarget);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Resolves and validates a working directory against existence and configured allowedCwdRoots.
 */
export function resolveAndValidateCwd(requestedCwd: string | undefined, config: AppConfig): string {
  const candidate = path.resolve(requestedCwd?.trim() || config.defaultCwd);

  if (!fs.existsSync(candidate)) {
    throw new TerminalBridgeError(
      'CWD_NOT_FOUND',
      `Working directory does not exist: ${candidate}`,
      400,
      { cwd: candidate },
    );
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(candidate);
  } catch (err) {
    throw new TerminalBridgeError(
      'CWD_NOT_FOUND',
      `Unable to access working directory: ${candidate}`,
      400,
      { cwd: candidate, reason: err instanceof Error ? err.message : String(err) },
    );
  }

  if (!stat.isDirectory()) {
    throw new TerminalBridgeError(
      'INVALID_INPUT',
      `Working directory path is not a directory: ${candidate}`,
      400,
      { cwd: candidate },
    );
  }

  if (config.allowedCwdRoots.length > 0) {
    const permitted = config.allowedCwdRoots.some((root) => isPathInsideRoot(candidate, root));
    if (!permitted) {
      throw new TerminalBridgeError(
        'CWD_NOT_ALLOWED',
        `Working directory "${candidate}" is outside the allowed root directories.`,
        403,
        { cwd: candidate, allowedCwdRoots: config.allowedCwdRoots },
      );
    }
  }

  return candidate;
}

/**
 * Merges host environment with sanitized session environment overrides.
 */
export function buildSessionEnv(overrides?: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string') {
      env[key] = value;
    }
  }
  if (overrides) {
    for (const [key, value] of Object.entries(overrides)) {
      if (key && typeof value === 'string' && !key.includes('=') && !key.includes('\0')) {
        env[key] = value;
      }
    }
  }
  env.TERM = env.TERM || 'xterm-256color';
  env.COLORTERM = env.COLORTERM || 'truecolor';
  return env;
}
