import type { Server as HttpServer } from 'node:http';
import { Server as SocketIOServer, type Socket } from 'socket.io';
import { z } from 'zod';
import { ShellTypeSchema, type AppConfig } from '../config/index.js';
import type { ScreenshotManager } from '../screenshot/screenshot-manager.js';
import type { TerminalManager } from '../terminal/terminal-manager.js';
import { normalizeError } from '../utils/errors.js';
import { getLogger } from '../utils/logger.js';

const CreatePayloadSchema = z.object({
  shell: ShellTypeSchema.optional(),
  cwd: z.string().min(1).optional(),
  cols: z.number().int().min(20).max(400).optional(),
  rows: z.number().int().min(5).max(150).optional(),
  env: z.record(z.string(), z.string()).optional(),
  idempotencyKey: z.string().min(1).max(128).optional(),
});

const AttachPayloadSchema = z.object({
  sessionId: z.string().min(1),
  mode: z.enum(['dashboard', 'playwright']).optional(),
});

const InputPayloadSchema = z.object({
  sessionId: z.string().min(1),
  data: z.string(),
});

const ResizePayloadSchema = z.object({
  sessionId: z.string().min(1),
  cols: z.number().int().min(20).max(400),
  rows: z.number().int().min(5).max(150),
});

const SessionIdPayloadSchema = z.object({
  sessionId: z.string().min(1),
});

const ApprovalActionPayloadSchema = z.object({
  sessionId: z.string().min(1),
  approvalId: z.string().min(1),
  approve: z.boolean(),
});

type AckCallback = (response: Record<string, unknown>) => void;

const LOBBY_ROOM = 'dashboard:lobby';

function sessionRoom(sessionId: string): string {
  return `session:${sessionId}`;
}

function sendAck(ack: AckCallback | undefined, payload: Record<string, unknown>): void {
  if (typeof ack === 'function') {
    ack(payload);
  }
}

/**
 * Configures Socket.IO bidirectional terminal streaming, session room isolation,
 * and browser/Playwright renderer presence tracking.
 */
export function setupTerminalSocket(
  httpServer: HttpServer,
  config: AppConfig,
  terminalManager: TerminalManager,
  screenshotManager?: ScreenshotManager,
): SocketIOServer {
  const logger = getLogger();

  const io = new SocketIOServer(httpServer, {
    cors: {
      origin: true,
      methods: ['GET', 'POST'],
      credentials: false,
    },
    maxHttpBufferSize: 1024 * 1024,
  });

  // Forward TerminalManager lifecycle and output events strictly to appropriate rooms.
  terminalManager.on('session:created', (summary) => {
    io.to(LOBBY_ROOM).emit('terminal:created', summary);
  });

  terminalManager.on('session:data', (payload) => {
    io.to(sessionRoom(payload.sessionId)).emit('terminal:data', payload);
  });

  terminalManager.on('session:resize', (payload) => {
    io.to(sessionRoom(payload.sessionId)).emit('terminal:resize', payload);
  });

  terminalManager.on('session:clear', (payload) => {
    io.to(sessionRoom(payload.sessionId)).emit('terminal:clear', payload);
  });

  terminalManager.on('session:exit', (payload) => {
    io.to(sessionRoom(payload.sessionId)).emit('terminal:exit', payload);
    io.to(LOBBY_ROOM).emit('terminal:exit', payload);
  });

  terminalManager.on('session:status', (summary) => {
    io.to(sessionRoom(summary.sessionId)).emit('terminal:status', summary);
    io.to(LOBBY_ROOM).emit('terminal:status', summary);
  });

  terminalManager.on('session:approval_required', (approval) => {
    io.to(sessionRoom(approval.sessionId)).emit('terminal:approval_required', approval);
    io.to(LOBBY_ROOM).emit('terminal:approval_required', approval);
  });

  terminalManager.on('session:approval_resolved', (payload) => {
    io.to(sessionRoom(payload.sessionId)).emit('terminal:approval_resolved', payload);
    io.to(LOBBY_ROOM).emit('terminal:approval_resolved', payload);
  });

  terminalManager.on('session:closed', (payload) => {
    io.to(sessionRoom(payload.sessionId)).emit('terminal:closed', payload);
    io.to(LOBBY_ROOM).emit('terminal:closed', payload);
    io.in(sessionRoom(payload.sessionId)).socketsLeave(sessionRoom(payload.sessionId));
  });

  if (screenshotManager) {
    screenshotManager.on('screenshot:captured', (payload) => {
      io.to(LOBBY_ROOM).emit('screenshot:captured', payload);
    });
  }

  io.on('connection', (socket: Socket) => {
    const attachedSessions = new Map<string, 'dashboard' | 'playwright'>();
    void socket.join(LOBBY_ROOM);

    logger.debug({ socketId: socket.id }, 'Socket client connected');

    const detachFromSession = (sessionId: string) => {
      const mode = attachedSessions.get(sessionId);
      if (!mode) return;
      attachedSessions.delete(sessionId);
      void socket.leave(sessionRoom(sessionId));
      try {
        const session = terminalManager.getSession(sessionId);
        if (mode === 'playwright') {
          session.setPlaywrightConnected(false);
        } else {
          session.detachBrowserClient(socket.id);
        }
      } catch {
        // Session may already be closed.
      }
    };

    socket.on('terminal:create', (rawPayload: unknown, ack?: AckCallback) => {
      try {
        const parsed = CreatePayloadSchema.parse(rawPayload ?? {});
        const session = terminalManager.createSession(parsed);
        const summary = session.getSummary();
        sendAck(ack, { ok: true, session: summary });
      } catch (err) {
        const normalized = normalizeError(err);
        socket.emit('terminal:error', normalized.toJSON().error);
        sendAck(ack, { ok: false, ...normalized.toJSON() });
      }
    });

    socket.on('terminal:attach', (rawPayload: unknown, ack?: AckCallback) => {
      try {
        const parsed = AttachPayloadSchema.parse(rawPayload);
        const mode = parsed.mode ?? 'dashboard';
        const session = terminalManager.getSession(parsed.sessionId);

        // Detach previous sessions for playwright single-session renderer pages or keep multi-tab dashboard cleanly tracked.
        if (!attachedSessions.has(session.sessionId)) {
          attachedSessions.set(session.sessionId, mode);
          void socket.join(sessionRoom(session.sessionId));
          if (mode === 'playwright') {
            session.setPlaywrightConnected(true);
          } else {
            session.attachBrowserClient(socket.id);
          }
        }

        const replayEvents = session.getReplayEvents();
        const summary = session.getSummary();
        const pendingApprovals = session.getPendingApprovals();

        sendAck(ack, {
          ok: true,
          session: summary,
          replayEvents,
          pendingApprovals,
        });
      } catch (err) {
        const normalized = normalizeError(err);
        socket.emit('terminal:error', normalized.toJSON().error);
        sendAck(ack, { ok: false, ...normalized.toJSON() });
      }
    });

    socket.on('terminal:input', (rawPayload: unknown, ack?: AckCallback) => {
      try {
        const parsed = InputPayloadSchema.parse(rawPayload);
        const session = terminalManager.getSession(parsed.sessionId);
        const result = session.write(parsed.data, { appendNewline: false });
        sendAck(ack, { ok: true, ...result });
      } catch (err) {
        const normalized = normalizeError(err);
        socket.emit('terminal:error', {
          sessionId: (rawPayload as { sessionId?: string })?.sessionId,
          ...normalized.toJSON().error,
        });
        sendAck(ack, { ok: false, ...normalized.toJSON() });
      }
    });

    socket.on('terminal:resize', (rawPayload: unknown, ack?: AckCallback) => {
      try {
        const parsed = ResizePayloadSchema.parse(rawPayload);
        const session = terminalManager.getSession(parsed.sessionId);
        const dims = session.resize(parsed.cols, parsed.rows);
        sendAck(ack, { ok: true, ...dims });
      } catch (err) {
        const normalized = normalizeError(err);
        socket.emit('terminal:error', {
          sessionId: (rawPayload as { sessionId?: string })?.sessionId,
          ...normalized.toJSON().error,
        });
        sendAck(ack, { ok: false, ...normalized.toJSON() });
      }
    });

    socket.on('terminal:detach', (rawPayload: unknown, ack?: AckCallback) => {
      try {
        const parsed = SessionIdPayloadSchema.parse(rawPayload);
        detachFromSession(parsed.sessionId);
        sendAck(ack, { ok: true, sessionId: parsed.sessionId });
      } catch (err) {
        const normalized = normalizeError(err);
        sendAck(ack, { ok: false, ...normalized.toJSON() });
      }
    });

    socket.on('terminal:close', (rawPayload: unknown, ack?: AckCallback) => {
      try {
        const parsed = SessionIdPayloadSchema.parse(rawPayload);
        detachFromSession(parsed.sessionId);
        const closed = terminalManager.closeSession(parsed.sessionId);
        sendAck(ack, { ok: true, session: closed });
      } catch (err) {
        const normalized = normalizeError(err);
        socket.emit('terminal:error', normalized.toJSON().error);
        sendAck(ack, { ok: false, ...normalized.toJSON() });
      }
    });

    socket.on('terminal:approval', (rawPayload: unknown, ack?: AckCallback) => {
      try {
        const parsed = ApprovalActionPayloadSchema.parse(rawPayload);
        const session = terminalManager.getSession(parsed.sessionId);
        const approval = parsed.approve
          ? session.approvePendingInput(parsed.approvalId)
          : session.rejectPendingInput(parsed.approvalId);
        sendAck(ack, { ok: true, approval, approved: parsed.approve });
      } catch (err) {
        const normalized = normalizeError(err);
        sendAck(ack, { ok: false, ...normalized.toJSON() });
      }
    });

    socket.on('disconnect', () => {
      for (const sessionId of Array.from(attachedSessions.keys())) {
        detachFromSession(sessionId);
      }
      logger.debug({ socketId: socket.id }, 'Socket client disconnected');
    });
  });

  return io;
}
