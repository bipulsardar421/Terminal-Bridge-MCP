import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { KeyModifierSchema } from '../../terminal/key-mapper.js';
import { toMcpErrorResult } from '../../utils/errors.js';
import type { TerminalBridgeBackend } from '../backend.js';

export const KeyboardStepSchema = z.object({
  type: z.enum(['key', 'shortcut', 'text', 'wait']).describe('Step type inside a keyboard sequence.'),
  key: z.string().min(1).optional().describe('Key name or single character (for type="key").'),
  modifiers: z.array(KeyModifierSchema).optional().describe('Optional modifiers for type="key".'),
  shortcut: z
    .string()
    .min(1)
    .optional()
    .describe('Human-readable shortcut string (e.g. "Ctrl+C", "Alt+Enter", "Shift+Tab") for type="shortcut".'),
  text: z.string().optional().describe('Text string to type (for type="text").'),
  rawSequence: z.string().min(1).optional().describe('Raw escape sequence (for type="key").'),
  repeat: z.number().int().min(1).max(100).optional().describe('Repeat count (1-100).'),
  delayMs: z.number().int().min(0).max(1000).optional().describe('Optional delay in ms between characters/repeats.'),
  ms: z.number().int().min(0).max(5000).optional().describe('Wait duration in ms (for type="wait").'),
  pressEnter: z.boolean().optional().describe('Press Enter after typing text (for type="text").'),
});

export const KeyboardToolInputSchema = z
  .object({
    sessionId: z.string().min(1).describe('Target terminal session ID.'),
    action: z
      .enum(['press', 'type', 'shortcut', 'sequence'])
      .describe(
        'Keyboard action: "press" (single key/char + optional modifiers), "shortcut" (e.g. "Ctrl+Shift+K" or "Alt+F"), "type" (text with optional delayMs/pressEnter/bracketedPaste), or "sequence" (ordered multi-step keyboard macro).',
      ),
    key: z
      .string()
      .min(1)
      .optional()
      .describe('Named special key (ENTER, TAB, ESCAPE, F1-F12, UP/DOWN/LEFT/RIGHT, HOME, END, PAGE_UP, PAGE_DOWN, BACKSPACE, DELETE, INSERT, SPACE) or single character (e.g. "a", "q", "/"). Used with action="press".'),
    modifiers: z
      .array(KeyModifierSchema)
      .optional()
      .describe('Optional modifier keys held with "key": ctrl, alt, shift.'),
    shortcut: z
      .string()
      .min(1)
      .optional()
      .describe('Shortcut string for action="shortcut", such as "Ctrl+C", "Ctrl+Shift+Right", "Alt+x", "Shift+Tab", or "F5".'),
    text: z
      .string()
      .optional()
      .describe('Text to type into the terminal PTY for action="type".'),
    rawSequence: z
      .string()
      .min(1)
      .optional()
      .describe('Optional raw escape/control sequence for action="press".'),
    repeat: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .describe('Repeat count (1-100) for action="press" or action="shortcut".'),
    delayMs: z
      .number()
      .int()
      .min(0)
      .max(1000)
      .optional()
      .describe('Optional delay in milliseconds between typed characters, repeated key presses, or sequence steps.'),
    pressEnter: z
      .boolean()
      .optional()
      .default(false)
      .describe('For action="type", press Enter (CR) after typing the text.'),
    bracketedPaste: z
      .boolean()
      .optional()
      .default(false)
      .describe('For action="type", wrap text in bracketed paste markers (ESC[200~ ... ESC[201~).'),
    respectApplicationCursor: z
      .boolean()
      .optional()
      .default(true)
      .describe('Use DECCKM application cursor sequences (ESC O A..D) when active in the terminal.'),
    steps: z
      .array(KeyboardStepSchema)
      .min(1)
      .max(50)
      .optional()
      .describe('Ordered list of keyboard steps for action="sequence".'),
  })
  .refine(
    (data) => {
      if (data.action === 'press') return Boolean(data.key || data.rawSequence);
      if (data.action === 'shortcut') return Boolean(data.shortcut);
      if (data.action === 'type') return data.text !== undefined;
      if (data.action === 'sequence') return Boolean(data.steps && data.steps.length > 0);
      return false;
    },
    {
      message:
        'Provide matching inputs for action: "press" requires key/rawSequence, "shortcut" requires shortcut, "type" requires text, and "sequence" requires steps.',
    },
  );

export function registerKeyboardTool(server: McpServer, backend: TerminalBridgeBackend): void {
  server.registerTool(
    'terminal_keyboard',
    {
      title: 'Terminal Virtual Keyboard',
      description:
        'Send virtual keyboard input scoped to a TerminalBridge PTY session: press any key or character with ctrl/alt/shift modifiers, trigger shortcuts ("Ctrl+C", "Alt+Enter", "Shift+Tab", "F1"-"F12"), type text with optional cadence/Enter/bracketed-paste, or run multi-step keyboard sequences.',
      inputSchema: KeyboardToolInputSchema,
    },
    async (args) => {
      try {
        const result = await backend.keyboard(args.sessionId, args);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  sessionId: args.sessionId,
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
