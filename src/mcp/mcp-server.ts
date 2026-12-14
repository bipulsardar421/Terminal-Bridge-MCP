import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { TerminalBridgeBackend } from './backend.js';
import { registerClearTool } from './tools/clear.js';
import { registerCloseTool } from './tools/close.js';
import { registerCreateTool } from './tools/create.js';
import { registerKeyboardTool } from './tools/keyboard.js';
import { registerListTool } from './tools/list.js';
import { registerMouseTool } from './tools/mouse.js';
import { registerReadTool } from './tools/read.js';
import { registerResizeTool } from './tools/resize.js';
import { registerScreenshotTool } from './tools/screenshot.js';
import { registerSendKeyTool } from './tools/send-key.js';
import { registerStatusTool } from './tools/status.js';
import { registerWriteTool } from './tools/write.js';

/**
 * Creates a configured McpServer instance with all 12 TerminalBridge MCP tools registered.
 */
export function createTerminalBridgeMcpServer(backend: TerminalBridgeBackend): McpServer {
  const server = new McpServer(
    {
      name: 'terminalbridge-mcp',
      version: '1.0.0',
    },
    {
      capabilities: {
        tools: {},
      },
    },
  );

  registerCreateTool(server, backend);
  registerListTool(server, backend);
  registerWriteTool(server, backend);
  registerSendKeyTool(server, backend);
  registerKeyboardTool(server, backend);
  registerMouseTool(server, backend);
  registerReadTool(server, backend);
  registerScreenshotTool(server, backend);
  registerResizeTool(server, backend);
  registerClearTool(server, backend);
  registerStatusTool(server, backend);
  registerCloseTool(server, backend);

  return server;
}
