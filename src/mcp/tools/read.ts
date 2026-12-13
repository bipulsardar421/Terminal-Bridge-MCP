import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { toMcpErrorResult } from '../../utils/errors.js';
import type { TerminalBridgeBackend } from '../backend.js';

export const ReadToolInputSchema = z.object({
  sessionId: z.string().min(1).describe('Target terminal session ID.'),
  lines: z
    .number()
    .int()
    .min(1)
    .max(5000)
    .optional()
    .describe('Optional maximum number of recent lines to return.'),
  since: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe('Optional sequence cursor; returns only output produced after this seq number.'),
  includeAnsi: z
    .boolean()
    .optional()
    .describe('Set true to include raw ANSI escape sequences instead of plain text.'),
});

export function registerReadTool(server: McpServer, backend: TerminalBridgeBackend): void {
  server.registerTool(
    'terminal_read',
    {
      title: 'Read Terminal Output',
      description:
        'Read recent bounded terminal output from a session, optionally filtered by line count or incremental sequence number.',
      inputSchema: ReadToolInputSchema,
    },
    async ({ sessionId, lines, since, includeAnsi }) => {
      try {
        const result = await backend.read(sessionId, { lines, since, includeAnsi });
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  sessionId,
                  ...result,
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
