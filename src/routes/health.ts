import { Router } from 'express';
import { getPublicSettings, type AppConfig } from '../config/index.js';
import type { ScreenshotManager } from '../screenshot/screenshot-manager.js';
import { probeAvailableShells } from '../terminal/shell-resolver.js';
import type { TerminalManager } from '../terminal/terminal-manager.js';

export interface HealthDependencies {
  config: AppConfig;
  terminalManager: TerminalManager;
  screenshotManager: ScreenshotManager;
  getMcpConnectionCount: () => number;
}

/**
 * Creates public health and capability status routes without exposing secrets or environment variables.
 */
export function createHealthRouter(deps: HealthDependencies): Router {
  const router = Router();

  router.get('/health', (_req, res) => {
    const sessions = deps.terminalManager.listSessions();
    const runningCount = sessions.filter((s) => s.status === 'running').length;

    res.json({
      status: 'ok',
      service: 'terminalbridge-mcp',
      version: '1.0.0',
      platform: process.platform,
      uptimeSeconds: Math.floor(process.uptime()),
      sessions: {
        total: sessions.length,
        running: runningCount,
        max: deps.config.maxSessions,
      },
      mcp: {
        connectedHttpSessions: deps.getMcpConnectionCount(),
        transport: 'streamable-http',
      },
      screenshotEngine: deps.screenshotManager.getStatus(),
      shells: probeAvailableShells(deps.config),
      defaults: {
        shell: deps.config.defaultShell,
        cols: deps.config.defaultCols,
        rows: deps.config.defaultRows,
      },
      settingsSummary: getPublicSettings(deps.config),
    });
  });

  return router;
}
