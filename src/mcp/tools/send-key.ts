import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { TerminalKeySchema } from '../../terminal/key-mapper.js';
import { toMcpErrorResult } from '../../utils/errors.js';
import type { TerminalBridgeBackend } from '../backend.js';

export const SendKeyToolInputSchema = z
  .object({
    sessionId: z.string().min(1).describe('Target terminal session ID.'),
    key: TerminalKeySchema.optional().describe(
      'Named special key: ENTER, ESCAPE, TAB, BACKSPACE, UP, DOWN, LEFT, RIGHT, HOME, END, PAGE_UP, PAGE_DOWN, CTRL_C, CTRL_D, CTRL_Z, CTRL_L, CTRL_A, CTRL_E, DELETE, or SPACE.',
    ),
    rawSequence: z
      .string()
      .min(1)
      .optional()
      .describe('Optional raw escape/control byte sequence when a custom sequence is needed.'),
    repeat: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .describe('Optional number of times to repeat the key (1-100).'),
  })
  .refine((data) => Boolean(data.key || data.rawSequence), {
    message: 'Provide either "key" or "rawSequence".',
  });

export function registerSendKeyTool(server: McpServer, backend: TerminalBridgeBackend): void {
  server.registerTool(
    'terminal_send_key',
    {
      title: 'Send Special Key',
      description:
        'Send a special keyboard input (arrows, Enter, Escape, Tab, Ctrl+C, etc.) or raw VT key sequence to a running terminal.',
      inputSchema: SendKeyToolInputSchema,
    },
    async ({ sessionId, key, rawSequence, repeat }) => {
      try {
        const result = await backend.sendKey(sessionId, { key, rawSequence, repeat });
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  sessionId,
                  key: key ?? null,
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
