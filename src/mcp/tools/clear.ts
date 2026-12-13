import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { toMcpErrorResult } from '../../utils/errors.js';
import type { TerminalBridgeBackend } from '../backend.js';

export const ClearToolInputSchema = z.object({
  sessionId: z.string().min(1).describe('Target terminal session ID.'),
});

export function registerClearTool(server: McpServer, backend: TerminalBridgeBackend): void {
  server.registerTool(
    'terminal_clear',
    {
      title: 'Clear Terminal Display',
      description:
        'Clear the terminal screen and scrollback buffer using VT control sequences and ConPTY synchronization.',
      inputSchema: ClearToolInputSchema,
    },
    async ({ sessionId }) => {
      try {
        const result = await backend.clear(sessionId);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ sessionId, ...result }, null, 2),
            },
          ],
        };
      } catch (err) {
        return toMcpErrorResult(err);
      }
    },
  );
}
