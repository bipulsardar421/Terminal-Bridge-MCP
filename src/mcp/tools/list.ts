import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { toMcpErrorResult } from '../../utils/errors.js';
import type { TerminalBridgeBackend } from '../backend.js';

export const ListToolInputSchema = z.object({});

export function registerListTool(server: McpServer, backend: TerminalBridgeBackend): void {
  server.registerTool(
    'terminal_list',
    {
      title: 'List Terminal Sessions',
      description:
        'List all managed persistent terminal sessions with shell, PID, working directory, dimensions, timestamps, and status.',
      inputSchema: ListToolInputSchema,
    },
    async () => {
      try {
        const sessions = await backend.listSessions();
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  count: sessions.length,
                  sessions: sessions.map((s) => ({
                    sessionId: s.sessionId,
                    shell: s.shell,
                    pid: s.pid,
                    cwd: s.cwd,
                    dimensions: { cols: s.cols, rows: s.rows },
                    createdAt: s.createdAt,
                    lastActivityAt: s.lastActivityAt,
                    status: s.status,
                    exitCode: s.exitCode,
                    rendererConnected: s.rendererConnected,
                  })),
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
