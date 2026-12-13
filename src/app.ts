import fs from 'node:fs';
import http, { type Server as HttpServer } from 'node:http';
import path from 'node:path';
import cors from 'cors';
import express, { type Express } from 'express';
import type { Server as SocketIOServer } from 'socket.io';
import type { AppConfig } from './config/index.js';
import { createApiRouter } from './routes/api.js';
import { createHealthRouter } from './routes/health.js';
import { ScreenshotManager } from './screenshot/screenshot-manager.js';
import { setupTerminalSocket } from './sockets/terminal-socket.js';
import { TerminalManager } from './terminal/terminal-manager.js';
import { getLogger } from './utils/logger.js';

export interface TerminalBridgeApp {
  app: Express;
  httpServer: HttpServer;
  io: SocketIOServer;
  config: AppConfig;
  terminalManager: TerminalManager;
  screenshotManager: ScreenshotManager;
  getBaseUrl: () => string;
  start: () => Promise<string>;
  stop: () => Promise<void>;
}

export interface CreateAppOptions {
  config: AppConfig;
  terminalManager?: TerminalManager;
  screenshotManager?: ScreenshotManager;
  getMcpConnectionCount?: () => number;
}

/**
 * Creates the Express HTTP application, Socket.IO server, and static frontend serving.
 * MCP transport mounting is intentionally kept separate in src/mcp/.
 */
export function createTerminalBridgeApp(options: CreateAppOptions): TerminalBridgeApp {
  const { config } = options;
  const logger = getLogger();
  const terminalManager = options.terminalManager ?? new TerminalManager(config);
  const screenshotManager =
    options.screenshotManager ?? new ScreenshotManager(config, terminalManager);
  const getMcpConnectionCount = options.getMcpConnectionCount ?? (() => 0);

  const app = express();
  app.disable('x-powered-by');

  app.use(
    cors({
      origin: true,
      credentials: false,
      methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
      allowedHeaders: [
        'Content-Type',
        'Authorization',
        'x-api-key',
        'mcp-session-id',
        'mcp-protocol-version',
        'last-event-id',
      ],
      exposedHeaders: ['mcp-session-id'],
    }),
  );

  app.use(express.json({ limit: '2mb' }));

  app.use(
    createHealthRouter({
      config,
      terminalManager,
      screenshotManager,
      getMcpConnectionCount,
    }),
  );

  app.use(
    createApiRouter({
      config,
      terminalManager,
      screenshotManager,
      getMcpConnectionCount,
    }),
  );

  const httpServer = http.createServer(app);
  const io = setupTerminalSocket(httpServer, config, terminalManager, screenshotManager);

  let activeBaseUrl = `http://${config.host}:${config.port}`;

  // Serve built frontend assets when available (registered cleanly via helper method).
  const mountFrontendStatic = () => {
    if (fs.existsSync(config.frontendDistDir)) {
      app.use(express.static(config.frontendDistDir));
      app.get('/{*splat}', (req, res, next) => {
        if (
          req.path.startsWith('/api') ||
          req.path.startsWith('/mcp') ||
          req.path.startsWith('/socket.io') ||
          req.path === '/health'
        ) {
          next();
          return;
        }
        const indexPath = path.join(config.frontendDistDir, 'index.html');
        if (fs.existsSync(indexPath)) {
          res.sendFile(indexPath);
          return;
        }
        next();
      });
    } else {
      app.get('/', (_req, res) => {
        res.status(200).type('text/html').send(`<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>TerminalBridge MCP</title></head>
<body style="background:#0d1117;color:#c9d1d9;font-family:monospace;padding:24px;">
  <h2>TerminalBridge MCP Backend Running</h2>
  <p>Frontend bundle not built yet. Run <code>npm run build:frontend</code> or <code>npm run dev:frontend</code>.</p>
</body>
</html>`);
      });
    }
  };

  const start = async (): Promise<string> => {
    mountFrontendStatic();
    await new Promise<void>((resolve, reject) => {
      httpServer.once('error', reject);
      httpServer.listen(config.port, config.host, () => {
        httpServer.off('error', reject);
        const addr = httpServer.address();
        const actualPort = typeof addr === 'object' && addr ? addr.port : config.port;
        config.port = actualPort;
        for (const hostName of ['127.0.0.1', 'localhost']) {
          const origin = `http://${hostName}:${actualPort}`;
          if (!config.allowedOrigins.includes(origin)) {
            config.allowedOrigins.push(origin);
          }
        }
        activeBaseUrl = `http://${config.host}:${actualPort}`;
        screenshotManager.setServerBaseUrl(activeBaseUrl);
        logger.info({ url: activeBaseUrl }, 'TerminalBridge HTTP/Socket.IO server listening');
        resolve();
      });
    });
    return activeBaseUrl;
  };

  const stop = async (): Promise<void> => {
    await screenshotManager.shutdown();
    terminalManager.closeAll();
    await new Promise<void>((resolve) => {
      io.close(() => {
        if (!httpServer.listening) {
          resolve();
          return;
        }
        httpServer.close(() => resolve());
      });
    });
  };

  return {
    app,
    httpServer,
    io,
    config,
    terminalManager,
    screenshotManager,
    getBaseUrl: () => activeBaseUrl,
    start,
    stop,
  };
}
