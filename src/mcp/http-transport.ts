import crypto from 'node:crypto';
import type { Express, Request, Response } from 'express';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import type { AppConfig } from '../config/index.js';
import { TerminalBridgeError } from '../utils/errors.js';
import { getLogger } from '../utils/logger.js';
import type { TerminalBridgeBackend } from './backend.js';
import { createTerminalBridgeMcpServer } from './mcp-server.js';

interface HttpMcpSessionEntry {
  transport: StreamableHTTPServerTransport;
  server: McpServer;
}

export interface StreamableHttpMcpController {
  getActiveSessionCount: () => number;
  closeAll: () => Promise<void>;
}

/**
 * Mounts the Streamable HTTP MCP transport onto an existing Express app.
 * Separated cleanly from Express app creation to preserve subsystem boundaries.
 */
export function mountStreamableHttpMcp(
  app: Express,
  config: AppConfig,
  backend: TerminalBridgeBackend,
  endpointPath = '/mcp',
): StreamableHttpMcpController {
  const logger = getLogger();
  const sessions = new Map<string, HttpMcpSessionEntry>();

  const handlePost = async (req: Request, res: Response): Promise<void> => {
    const rawSessionId = req.headers['mcp-session-id'];
    const sessionId = typeof rawSessionId === 'string' ? rawSessionId : undefined;

    if (sessionId) {
      const existing = sessions.get(sessionId);
      if (!existing) {
        res.status(404).json(
          new TerminalBridgeError('SESSION_NOT_FOUND', 'Unknown MCP session ID.', 404).toJSON(),
        );
        return;
      }
      await existing.transport.handleRequest(req, res, req.body);
      return;
    }

    if (!isInitializeRequest(req.body)) {
      res.status(400).json(
        new TerminalBridgeError(
          'INVALID_INPUT',
          'Missing mcp-session-id header for non-initialization MCP request.',
          400,
        ).toJSON(),
      );
      return;
    }

    const server = createTerminalBridgeMcpServer(backend);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => crypto.randomUUID(),
      onsessioninitialized: (initializedId) => {
        sessions.set(initializedId, { transport, server });
        logger.info({ mcpSessionId: initializedId }, 'Initialized Streamable HTTP MCP session');
      },
      onsessionclosed: (closedId) => {
        sessions.delete(closedId);
        logger.info({ mcpSessionId: closedId }, 'Closed Streamable HTTP MCP session');
      },
    });

    transport.onclose = () => {
      if (transport.sessionId) {
        sessions.delete(transport.sessionId);
      }
      void server.close();
    };

    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  };

  const handleGetOrDelete = async (req: Request, res: Response): Promise<void> => {
    const rawSessionId = req.headers['mcp-session-id'];
    const sessionId = typeof rawSessionId === 'string' ? rawSessionId : undefined;
    if (!sessionId || !sessions.has(sessionId)) {
      res.status(400).json(
        new TerminalBridgeError(
          'INVALID_INPUT',
          'Valid mcp-session-id header is required for GET/DELETE MCP requests.',
          400,
        ).toJSON(),
      );
      return;
    }

    const entry = sessions.get(sessionId)!;
    await entry.transport.handleRequest(req, res);
  };

  app.post(endpointPath, (req, res) => {
    void handlePost(req, res).catch((err) => {
      logger.error(
        { err: err instanceof Error ? err.message : String(err) },
        'Streamable HTTP MCP POST handler error',
      );
      if (!res.headersSent) {
        res.status(500).json(
          new TerminalBridgeError('INTERNAL_ERROR', 'MCP transport request failed.', 500).toJSON(),
        );
      }
    });
  });

  app.get(endpointPath, (req, res) => {
    void handleGetOrDelete(req, res).catch((err) => {
      logger.error(
        { err: err instanceof Error ? err.message : String(err) },
        'Streamable HTTP MCP GET handler error',
      );
      if (!res.headersSent) {
        res.status(500).json(
          new TerminalBridgeError('INTERNAL_ERROR', 'MCP stream request failed.', 500).toJSON(),
        );
      }
    });
  });

  app.delete(endpointPath, (req, res) => {
    void handleGetOrDelete(req, res).catch((err) => {
      logger.error(
        { err: err instanceof Error ? err.message : String(err) },
        'Streamable HTTP MCP DELETE handler error',
      );
      if (!res.headersSent) {
        res.status(500).json(
          new TerminalBridgeError('INTERNAL_ERROR', 'MCP session delete failed.', 500).toJSON(),
        );
      }
    });
  });

  return {
    getActiveSessionCount: () => sessions.size,
    closeAll: async () => {
      for (const [id, entry] of sessions.entries()) {
        sessions.delete(id);
        try {
          await entry.transport.close();
          await entry.server.close();
        } catch {
          // Ignore close errors during shutdown.
        }
      }
    },
  };
}
