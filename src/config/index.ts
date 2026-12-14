import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { z } from 'zod';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Project root resolved relative to source/dist module location rather than process.cwd().
 */
export const PROJECT_ROOT = path.resolve(__dirname, '..', '..');

dotenv.config({
  path: path.join(PROJECT_ROOT, '.env'),
  quiet: true,
});

export const ShellTypeSchema = z.enum(['powershell', 'pwsh', 'cmd', 'wsl']);
export type ShellType = z.infer<typeof ShellTypeSchema>;

export const SettingsUpdateSchema = z.object({
  defaultShell: ShellTypeSchema.optional(),
  defaultCwd: z.string().min(1).optional(),
  defaultCols: z.number().int().min(20).max(400).optional(),
  defaultRows: z.number().int().min(5).max(150).optional(),
  maxSessions: z.number().int().min(1).max(50).optional(),
  requirePrivilegedApproval: z.boolean().optional(),
  allowedCwdRoots: z.array(z.string()).optional(),
  allowedShells: z.array(ShellTypeSchema).min(1).optional(),
  screenshot: z
    .object({
      width: z.number().int().min(320).max(3840).optional(),
      height: z.number().int().min(200).max(2160).optional(),
      deviceScaleFactor: z.number().min(1).max(3).optional(),
      settleMs: z.number().int().min(0).max(5000).optional(),
    })
    .optional(),
});

export type SettingsUpdate = z.infer<typeof SettingsUpdateSchema>;

export interface AppConfig {
  host: string;
  port: number;
  authToken: string;
  allowUnauthenticatedLocalUi: boolean;
  allowedOrigins: string[];
  defaultShell: ShellType;
  defaultCwd: string;
  defaultCols: number;
  defaultRows: number;
  useConptyDll: boolean;
  maxSessions: number;
  maxBufferLines: number;
  maxBufferBytes: number;
  sessionIdleTimeoutMs: number;
  allowedCwdRoots: string[];
  allowedShells: ShellType[];
  requirePrivilegedApproval: boolean;
  screenshot: {
    width: number;
    height: number;
    deviceScaleFactor: number;
    outputDir: string;
    autoLaunch: boolean;
    channel: string;
    headless: boolean;
    settleMs: number;
  };
  logLevel: string;
  logFile: string;
  frontendDistDir: string;
  externalServerUrl: string;
}

function parseBool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

function parseIntClamped(
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const parsed = Number.parseInt(value ?? '', 10);
  if (Number.isNaN(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

function parseCsv(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function resolveDefaultCwd(rawCwd: string | undefined): string {
  const candidate = rawCwd?.trim() ? path.resolve(rawCwd.trim()) : PROJECT_ROOT;
  try {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
      return candidate;
    }
  } catch {
    // Fall back to user home if candidate is inaccessible.
  }
  return process.env.USERPROFILE || process.env.HOME || PROJECT_ROOT;
}

function resolveAllowedShells(raw: string | undefined): ShellType[] {
  const items = parseCsv(raw);
  if (items.length === 0) {
    return ['powershell', 'pwsh', 'cmd', 'wsl'];
  }
  const parsed = items
    .map((item) => ShellTypeSchema.safeParse(item))
    .filter((res): res is { success: true; data: ShellType } => res.success)
    .map((res) => res.data);
  return parsed.length > 0 ? parsed : ['powershell', 'pwsh', 'cmd', 'wsl'];
}

/**
 * Builds an AppConfig object from environment variables and optional overrides.
 */
export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const host = overrides.host ?? (process.env.HOST?.trim() || '127.0.0.1');
  const port = overrides.port ?? parseIntClamped(process.env.PORT, 3100, 0, 65535);
  const envToken = process.env.TERMINALBRIDGE_AUTH_TOKEN?.trim();
  const authToken = overrides.authToken ?? (envToken || crypto.randomBytes(24).toString('hex'));

  const defaultOrigins = [
    `http://127.0.0.1:${port}`,
    `http://localhost:${port}`,
    'http://127.0.0.1:5173',
    'http://localhost:5173',
  ];
  const configuredOrigins = parseCsv(process.env.ALLOWED_ORIGINS);
  const allowedOrigins =
    overrides.allowedOrigins ?? (configuredOrigins.length > 0 ? configuredOrigins : defaultOrigins);

  const shellCandidate = ShellTypeSchema.safeParse(process.env.DEFAULT_SHELL?.trim() || 'powershell');
  const defaultShell = overrides.defaultShell ?? (shellCandidate.success ? shellCandidate.data : 'powershell');

  const rawScreenshotDir = process.env.SCREENSHOT_DIR?.trim() || './screenshots';
  const screenshotDir = path.isAbsolute(rawScreenshotDir)
    ? rawScreenshotDir
    : path.resolve(PROJECT_ROOT, rawScreenshotDir);

  const rawLogFile = process.env.LOG_FILE?.trim() || './logs/terminalbridge.log';
  const logFile = path.isAbsolute(rawLogFile) ? rawLogFile : path.resolve(PROJECT_ROOT, rawLogFile);

  const allowedRootsRaw = parseCsv(process.env.ALLOWED_CWD_ROOTS).map((p) => path.resolve(p));

  return {
    host,
    port,
    authToken,
    allowUnauthenticatedLocalUi:
      overrides.allowUnauthenticatedLocalUi ??
      parseBool(process.env.ALLOW_UNAUTHENTICATED_LOCAL_UI, true),
    allowedOrigins,
    defaultShell,
    defaultCwd: overrides.defaultCwd ?? resolveDefaultCwd(process.env.DEFAULT_CWD),
    defaultCols: overrides.defaultCols ?? parseIntClamped(process.env.DEFAULT_COLS, 120, 20, 400),
    defaultRows: overrides.defaultRows ?? parseIntClamped(process.env.DEFAULT_ROWS, 36, 5, 150),
    useConptyDll: overrides.useConptyDll ?? parseBool(process.env.USE_CONPTY_DLL, true),
    maxSessions: overrides.maxSessions ?? parseIntClamped(process.env.MAX_SESSIONS, 10, 1, 50),
    maxBufferLines:
      overrides.maxBufferLines ?? parseIntClamped(process.env.MAX_BUFFER_LINES, 5000, 100, 50000),
    maxBufferBytes:
      overrides.maxBufferBytes ??
      parseIntClamped(process.env.MAX_BUFFER_BYTES, 2 * 1024 * 1024, 65536, 32 * 1024 * 1024),
    sessionIdleTimeoutMs:
      overrides.sessionIdleTimeoutMs ??
      parseIntClamped(process.env.SESSION_IDLE_TIMEOUT_MS, 0, 0, 86_400_000),
    allowedCwdRoots: overrides.allowedCwdRoots ?? allowedRootsRaw,
    allowedShells: overrides.allowedShells ?? resolveAllowedShells(process.env.ALLOWED_SHELLS),
    requirePrivilegedApproval:
      overrides.requirePrivilegedApproval ??
      parseBool(process.env.REQUIRE_PRIVILEGED_APPROVAL, false),
    screenshot: {
      width: overrides.screenshot?.width ?? parseIntClamped(process.env.SCREENSHOT_WIDTH, 1280, 320, 3840),
      height:
        overrides.screenshot?.height ?? parseIntClamped(process.env.SCREENSHOT_HEIGHT, 800, 200, 2160),
      deviceScaleFactor:
        overrides.screenshot?.deviceScaleFactor ??
        Math.max(1, Math.min(3, Number.parseFloat(process.env.SCREENSHOT_DEVICE_SCALE ?? '1') || 1)),
      outputDir: overrides.screenshot?.outputDir ?? screenshotDir,
      autoLaunch:
        overrides.screenshot?.autoLaunch ?? parseBool(process.env.SCREENSHOT_AUTO_LAUNCH, true),
      channel: overrides.screenshot?.channel ?? (process.env.PLAYWRIGHT_CHANNEL?.trim() || ''),
      headless:
        overrides.screenshot?.headless ?? parseBool(process.env.PLAYWRIGHT_HEADLESS, true),
      settleMs: overrides.screenshot?.settleMs ?? parseIntClamped(process.env.SCREENSHOT_SETTLE_MS, 120, 0, 5000),
    },
    logLevel: overrides.logLevel ?? (process.env.LOG_LEVEL?.trim() || 'info'),
    logFile: overrides.logFile ?? logFile,
    frontendDistDir: overrides.frontendDistDir ?? path.join(PROJECT_ROOT, 'frontend', 'dist'),
    externalServerUrl: overrides.externalServerUrl ?? (process.env.TERMINALBRIDGE_URL?.trim() || ''),
  };
}

/**
 * Returns a sanitized view of runtime configuration safe to display in the UI (never includes authToken).
 */
export function getPublicSettings(config: AppConfig) {
  return {
    host: config.host,
    port: config.port,
    allowUnauthenticatedLocalUi: config.allowUnauthenticatedLocalUi,
    defaultShell: config.defaultShell,
    defaultCwd: config.defaultCwd,
    defaultCols: config.defaultCols,
    defaultRows: config.defaultRows,
    maxSessions: config.maxSessions,
    maxBufferLines: config.maxBufferLines,
    maxBufferBytes: config.maxBufferBytes,
    allowedCwdRoots: config.allowedCwdRoots,
    allowedShells: config.allowedShells,
    requirePrivilegedApproval: config.requirePrivilegedApproval,
    screenshot: {
      width: config.screenshot.width,
      height: config.screenshot.height,
      deviceScaleFactor: config.screenshot.deviceScaleFactor,
      autoLaunch: config.screenshot.autoLaunch,
      headless: config.screenshot.headless,
      settleMs: config.screenshot.settleMs,
    },
  };
}
