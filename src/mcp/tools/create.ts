import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { ShellTypeSchema } from '../../config/index.js';
import { toMcpErrorResult } from '../../utils/errors.js';
import type { TerminalBridgeBackend } from '../backend.js';

export const CreateToolInputSchema = z.object({
  shell: ShellTypeSchema.optional().describe(
    'Shell executable to launch: powershell, pwsh, cmd, or wsl. Defaults to configured server default.',
  ),
  cwd: z.string().min(1).optional().describe('Optional initial working directory path on host.'),
  cols: z.number().int().min(20).max(400).optional().describe('Initial terminal width in columns.'),
  rows: z.number().int().min(5).max(150).optional().describe('Initial terminal height in rows.'),
  env: z
    .record(z.string(), z.string())
    .optional()
    .describe('Optional environment variable overrides for the spawned shell.'),
  idempotencyKey: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe('Optional idempotency key to avoid duplicate session creation on retries.'),
});

export function registerCreateTool(server: McpServer, backend: TerminalBridgeBackend): void {
  server.registerTool(
    'terminal_create',
    {
      title: 'Create Terminal Session',
      description:
        'Create a new persistent Windows PTY terminal session (PowerShell, PowerShell 7, CMD, or WSL) shared with the web terminal UI.',
      inputSchema: CreateToolInputSchema,
    },
    async (args) => {
      try {
        const session = await backend.createSession(args);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  sessionId: session.sessionId,
                  shell: session.shell,
                  cwd: session.cwd,
                  pid: session.pid,
                  cols: session.cols,
                  rows: session.rows,
                  status: session.status,
                  createdAt: session.createdAt,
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
