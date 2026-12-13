import { createTerminalBridgeApp } from './app.js';
import { loadConfig } from './config/index.js';
import { LocalTerminalBridgeBackend } from './mcp/backend.js';
import { mountStreamableHttpMcp } from './mcp/http-transport.js';
import { getLogger } from './utils/logger.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = getLogger({ level: config.logLevel, logFile: config.logFile });

  let mcpSessionCounter = () => 0;
  const bridgeApp = createTerminalBridgeApp({
    config,
    getMcpConnectionCount: () => mcpSessionCounter(),
  });

  const backend = new LocalTerminalBridgeBackend(
    bridgeApp.terminalManager,
    bridgeApp.screenshotManager,
  );
  const httpMcp = mountStreamableHttpMcp(bridgeApp.app, config, backend, '/mcp');
  mcpSessionCounter = httpMcp.getActiveSessionCount;

  const baseUrl = await bridgeApp.start();

  logger.info(
    {
      webDashboardUrl: baseUrl,
      mcpHttpUrl: `${baseUrl}/mcp`,
    },
    'TerminalBridge MCP Server ready',
  );
  process.stderr.write(
    `[TerminalBridge] Web Dashboard: ${baseUrl}\n[TerminalBridge] Streamable HTTP MCP: ${baseUrl}/mcp (open access)\n`,
  );

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    logger.info('Shutting down TerminalBridge MCP Server...');
    await httpMcp.closeAll();
    await bridgeApp.stop();
    process.exit(0);
  };

  process.on('SIGINT', () => {
    void shutdown();
  });
  process.on('SIGTERM', () => {
    void shutdown();
  });
}

main().catch((err) => {
  const logger = getLogger();
  logger.fatal(
    { err: err instanceof Error ? err.stack || err.message : String(err) },
    'Fatal error starting TerminalBridge MCP Server',
  );
  process.exit(1);
});
