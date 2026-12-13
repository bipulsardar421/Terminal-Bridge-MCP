import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { getLogger } from '../utils/logger.js';
import type { TerminalBridgeBackend } from './backend.js';
import { createTerminalBridgeMcpServer } from './mcp-server.js';

export interface StdioMcpConnection {
  server: McpServer;
  transport: StdioServerTransport;
  close: () => Promise<void>;
}

/**
 * Starts the MCP server over STDIO transport (kept separate from Express HTTP initialization).
 */
export async function startStdioMcpTransport(
  backend: TerminalBridgeBackend,
  onClose?: () => Promise<void> | void,
): Promise<StdioMcpConnection> {
  const logger = getLogger();
  const server = createTerminalBridgeMcpServer(backend);
  const transport = new StdioServerTransport();

  transport.onclose = () => {
    logger.info('STDIO MCP transport closed');
    if (onClose) {
      void onClose();
    }
  };

  transport.onerror = (err) => {
    logger.error({ err: err.message }, 'STDIO MCP transport error');
  };

  await server.connect(transport);
  logger.info('TerminalBridge MCP STDIO transport ready');

  return {
    server,
    transport,
    close: async () => {
      await server.close();
    },
  };
}
