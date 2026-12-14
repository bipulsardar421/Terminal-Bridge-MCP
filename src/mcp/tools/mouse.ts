import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  MouseActionSchema,
  MouseButtonSchema,
  MouseModifierSchema,
  MouseScrollDirectionSchema,
} from '../../terminal/mouse-mapper.js';
import { toMcpErrorResult } from '../../utils/errors.js';
import type { TerminalBridgeBackend } from '../backend.js';

export const MouseToolInputSchema = z
  .object({
    sessionId: z.string().min(1).describe('Target terminal session ID.'),
    action: MouseActionSchema.describe(
      'Mouse action inside the terminal session: click, double_click, triple_click, right_click, middle_click, down, up, move, drag, or scroll.',
    ),
    col: z
      .number()
      .int()
      .min(1)
      .max(400)
      .optional()
      .describe('1-based terminal column coordinate (1..cols). Supply (col, row) or screenshot pixels (x, y).'),
    row: z
      .number()
      .int()
      .min(1)
      .max(150)
      .optional()
      .describe('1-based terminal row coordinate (1..rows). Supply (col, row) or screenshot pixels (x, y).'),
    x: z
      .number()
      .min(0)
      .max(4000)
      .optional()
      .describe('Pixel X coordinate from terminal_screenshot (relative to image top-left), mapped automatically to terminal column.'),
    y: z
      .number()
      .min(0)
      .max(4000)
      .optional()
      .describe('Pixel Y coordinate from terminal_screenshot (relative to image top-left), mapped automatically to terminal row.'),
    toCol: z
      .number()
      .int()
      .min(1)
      .max(400)
      .optional()
      .describe('1-based target column for action="drag".'),
    toRow: z
      .number()
      .int()
      .min(1)
      .max(150)
      .optional()
      .describe('1-based target row for action="drag".'),
    toX: z
      .number()
      .min(0)
      .max(4000)
      .optional()
      .describe('Target screenshot pixel X for action="drag".'),
    toY: z
      .number()
      .min(0)
      .max(4000)
      .optional()
      .describe('Target screenshot pixel Y for action="drag".'),
    button: MouseButtonSchema.optional().describe(
      'Mouse button for click/down/up/drag (defaults to "left"; for action="move", omit for hover or specify a held button).',
    ),
    modifiers: z
      .array(MouseModifierSchema)
      .optional()
      .describe('Optional modifier keys held during the mouse event: ctrl, alt, shift.'),
    scrollDirection: MouseScrollDirectionSchema.optional()
      .default('up')
      .describe('Wheel direction for action="scroll": up, down, left, or right.'),
    scrollAmount: z
      .number()
      .int()
      .min(1)
      .max(50)
      .optional()
      .default(3)
      .describe('Number of wheel ticks or scroll lines (1-50, default 3).'),
    forcePtyMouse: z
      .boolean()
      .optional()
      .default(false)
      .describe('Send SGR/VT mouse sequences to the PTY even if mouse-tracking DECSET modes were not emitted. Defaults to false so plain shells never receive garbage text.'),
  })
  .refine(
    (data) => {
      const hasColRow = data.col !== undefined && data.row !== undefined;
      const partialColRow = (data.col !== undefined) !== (data.row !== undefined);
      const hasXY = data.x !== undefined && data.y !== undefined;
      const partialXY = (data.x !== undefined) !== (data.y !== undefined);
      if (partialColRow || partialXY) return false;
      if (data.action !== 'scroll' && !hasColRow && !hasXY) return false;
      if (data.action === 'drag') {
        const hasToColRow = data.toCol !== undefined && data.toRow !== undefined;
        const partialToColRow = (data.toCol !== undefined) !== (data.toRow !== undefined);
        const hasToXY = data.toX !== undefined && data.toY !== undefined;
        const partialToXY = (data.toX !== undefined) !== (data.toY !== undefined);
        if (partialToColRow || partialToXY) return false;
        if (!hasToColRow && !hasToXY) return false;
      }
      return true;
    },
    {
      message:
        'Provide paired (col, row) or (x, y) coordinates (required for all actions except scroll), and paired (toCol, toRow) or (toX, toY) for drag.',
    },
  );

export function registerMouseTool(server: McpServer, backend: TerminalBridgeBackend): void {
  server.registerTool(
    'terminal_mouse',
    {
      title: 'Terminal Virtual Mouse',
      description:
        'Send virtual mouse events scoped strictly to a TerminalBridge PTY session / xterm.js viewport using 1-based cell (col, row) or terminal_screenshot pixel (x, y) coordinates. Automatically emits SGR/X10/UTF8/URXVT VT mouse sequences to mouse-aware TUIs, or scrolls/selects cleanly in the xterm.js viewport when mouse tracking is inactive.',
      inputSchema: MouseToolInputSchema,
    },
    async (args) => {
      try {
        const result = await backend.mouse(args.sessionId, args);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (err) {
        return toMcpErrorResult(err);
      }
    },
  );
}
