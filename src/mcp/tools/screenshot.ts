import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { toMcpErrorResult } from '../../utils/errors.js';
import type { TerminalBridgeBackend } from '../backend.js';

export const ScreenshotToolInputSchema = z.object({
  sessionId: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Optional terminal session ID. Required when multiple sessions are active; defaults to the sole active session.',
    ),
  fullPage: z
    .boolean()
    .optional()
    .default(false)
    .describe('Capture the full renderer page instead of only the xterm.js terminal container.'),
  includeTimestamp: z
    .boolean()
    .optional()
    .default(true)
    .describe('Include capture metadata (sessionId, width, height, timestamp) alongside the PNG image.'),
  width: z
    .number()
    .int()
    .min(320)
    .max(3840)
    .optional()
    .describe('Optional browser viewport width override in pixels.'),
  height: z
    .number()
    .int()
    .min(200)
    .max(2160)
    .optional()
    .describe('Optional browser viewport height override in pixels.'),
});

export function registerScreenshotTool(server: McpServer, backend: TerminalBridgeBackend): void {
  server.registerTool(
    'terminal_screenshot',
    {
      title: 'Capture Terminal Screenshot',
      description:
        'Capture a real PNG screenshot of the browser-rendered xterm.js terminal UI (colors, cursor, menus, TUI layout) via Playwright and return it as MCP image content.',
      inputSchema: ScreenshotToolInputSchema,
    },
    async ({ sessionId, fullPage, includeTimestamp, width, height }) => {
      try {
        const capture = await backend.screenshot(sessionId, {
          fullPage,
          includeTimestamp,
          width,
          height,
        });

        const content: Array<
          | { type: 'image'; data: string; mimeType: string }
          | { type: 'text'; text: string }
        > = [
          {
            type: 'image',
            data: capture.base64,
            mimeType: 'image/png',
          },
        ];

        if (includeTimestamp) {
          content.push({
            type: 'text',
            text: JSON.stringify(
              {
                sessionId: capture.sessionId,
                width: capture.width,
                height: capture.height,
                cols: capture.cols,
                rows: capture.rows,
                ...(capture.grid ? { grid: capture.grid } : {}),
                timestamp: capture.timestamp,
              },
              null,
              2,
            ),
          });
        }

        return { content };
      } catch (err) {
        return toMcpErrorResult(err);
      }
    },
  );
}
