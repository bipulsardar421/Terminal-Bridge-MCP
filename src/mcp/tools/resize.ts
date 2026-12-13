import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { toMcpErrorResult } from '../../utils/errors.js';
import type { TerminalBridgeBackend } from '../backend.js';

export const ResizeToolInputSchema = z.object({
  sessionId: z.string().min(1).describe('Target terminal session ID.'),
  cols: z.number().int().min(20).max(400).describe('New terminal width in columns (20-400).'),
  rows: z.number().int().min(5).max(150).describe('New terminal height in rows (5-150).'),
});

export function registerResizeTool(server: McpServer, backend: TerminalBridgeBackend): void {
  server.registerTool(
    'terminal_resize',
    {
      title: 'Resize Terminal',
      description:
        'Resize both the backend node-pty process and all connected xterm.js browser renderers.',
      inputSchema: ResizeToolInputSchema,
    },
    async ({ sessionId, cols, rows }) => {
      try {
        const dims = await backend.resize(sessionId, cols, rows);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ sessionId, ...dims }, null, 2),
            },
          ],
        };
      } catch (err) {
        return toMcpErrorResult(err);
      }
    },
  );
}
