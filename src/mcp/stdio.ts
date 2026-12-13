#!/usr/bin/env node
import { createTerminalBridgeApp, type TerminalBridgeApp } from '../app.js';
import { loadConfig } from '../config/index.js';
import { getLogger } from '../utils/logger.js';
import {
  LocalTerminalBridgeBackend,
  RemoteHttpBridgeBackend,
  type TerminalBridgeBackend,
} from './backend.js';
import { startStdioMcpTransport } from './stdio-transport.js';

async function canReachSharedServer(baseUrl: string, authToken: string): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 1200);
    const res = await fetch(`${baseUrl.replace(/\/$/, '')}/health`, {
      headers: authToken ? { Authorization: `Bearer ${authToken}` } : {},
      signal: controller.signal,
    });
    clearTimeout(timeout);
    if (!res.ok) return false;
    const data = (await res.json()) as { service?: string };
    return data.service === 'terminalbridge-mcp';
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = getLogger({ level: config.logLevel, logFile: config.logFile });

  let backend: TerminalBridgeBackend;
  let embeddedApp: TerminalBridgeApp | null = null;

  const candidateExternalUrl =
    config.externalServerUrl ||
    (config.port > 0 ? `http://${config.host}:${config.port}` : '');

  if (
    candidateExternalUrl &&
    (await canReachSharedServer(candidateExternalUrl, config.authToken))
  ) {
    logger.info(
      { url: candidateExternalUrl },
      'STDIO MCP attaching to existing TerminalBridge server',
    );
    backend = new RemoteHttpBridgeBackend(candidateExternalUrl, config.authToken);
  } else {
    embeddedApp = createTerminalBridgeApp({ config });
    try {
      const url = await embeddedApp.start();
      logger.info({ url }, 'STDIO MCP started embedded TerminalBridge web + screenshot server');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EADDRINUSE') {
        // Port already occupied by another process; fall back to ephemeral localhost port.
        embeddedApp.config.port = 0;
        const url = await embeddedApp.start();
        logger.warn(
          { url },
          'Configured port was busy; embedded TerminalBridge UI/renderer bound ephemeral port',
        );
      } else {
        throw err;
      }
    }

    backend = new LocalTerminalBridgeBackend(
      embeddedApp.terminalManager,
      embeddedApp.screenshotManager,
    );
  }

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('Shutting down TerminalBridge STDIO MCP server...');
    if (embeddedApp) {
      await embeddedApp.stop();
    }
    process.exit(0);
  };

  process.on('SIGINT', () => {
    void shutdown();
  });
  process.on('SIGTERM', () => {
    void shutdown();
  });

  await startStdioMcpTransport(backend, shutdown);
}

main().catch((err) => {
  const logger = getLogger();
  logger.fatal(
    { err: err instanceof Error ? err.stack || err.message : String(err) },
    'Fatal error starting TerminalBridge STDIO MCP server',
  );
  process.exit(1);
});
