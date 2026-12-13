import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { toMcpErrorResult } from '../../utils/errors.js';
import type { TerminalBridgeBackend } from '../backend.js';

export const CloseToolInputSchema = z.object({
  sessionId: z.string().min(1).describe('Explicit ID of the terminal session to terminate and remove.'),
});

export function registerCloseTool(server: McpServer, backend: TerminalBridgeBackend): void {
  server.registerTool(
    'terminal_close',
    {
      title: 'Close Terminal Session',
      description:
        'Terminate a terminal PTY process and clean up all associated buffers and browser renderer pages.',
      inputSchema: CloseToolInputSchema,
    },
    async ({ sessionId }) => {
      try {
        const closed = await backend.close(sessionId);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  sessionId: closed.sessionId,
                  status: closed.status,
                  pid: closed.pid,
                  shell: closed.shell,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err) {
        return toMcpErrorResult(err);
      }
    },
  );
}
