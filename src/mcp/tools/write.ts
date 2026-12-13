import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { toMcpErrorResult } from '../../utils/errors.js';
import type { TerminalBridgeBackend } from '../backend.js';

export const WriteToolInputSchema = z.object({
  sessionId: z.string().min(1).describe('Target terminal session ID returned by terminal_create.'),
  text: z.string().describe('Text or command string to write to the terminal PTY input stream.'),
  appendNewline: z
    .boolean()
    .default(false)
    .describe('Set true to press Enter (CR) after writing text. Defaults to false.'),
});

export function registerWriteTool(server: McpServer, backend: TerminalBridgeBackend): void {
  server.registerTool(
    'terminal_write',
    {
      title: 'Write To Terminal',
      description:
        'Send text or commands to an existing persistent terminal session. Does not append Enter/newline unless appendNewline is true.',
      inputSchema: WriteToolInputSchema,
    },
    async ({ sessionId, text, appendNewline }) => {
      try {
        const result = await backend.write(sessionId, text, appendNewline);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  sessionId,
                  appendNewline,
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
