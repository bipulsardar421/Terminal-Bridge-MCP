import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { toMcpErrorResult } from '../../utils/errors.js';
import type { TerminalBridgeBackend } from '../backend.js';

export const StatusToolInputSchema = z.object({
  sessionId: z.string().min(1).describe('Target terminal session ID.'),
});

export function registerStatusTool(server: McpServer, backend: TerminalBridgeBackend): void {
  server.registerTool(
    'terminal_status',
    {
      title: 'Get Terminal Status',
      description:
        'Retrieve process status, PID, shell, dimensions, last activity timestamp, exit code, and browser/Playwright renderer connection status.',
      inputSchema: StatusToolInputSchema,
    },
    async ({ sessionId }) => {
      try {
        const info = await backend.status(sessionId);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  sessionId: info.sessionId,
                  status: info.status,
                  pid: info.pid,
                  shell: info.shell,
                  cwd: info.cwd,
                  dimensions: { cols: info.cols, rows: info.rows },
                  lastActivityAt: info.lastActivityAt,
                  exitCode: info.exitCode,
                  exitSignal: info.exitSignal,
                  errorMessage: info.errorMessage,
                  rendererConnected: info.rendererConnected,
                  browserClientCount: info.browserClientCount,
                  playwrightRendererConnected: info.playwrightRendererConnected,
                  outputSeq: info.outputSeq,
                  pendingApprovalCount: info.pendingApprovalCount,
                  modes: info.modes,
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
