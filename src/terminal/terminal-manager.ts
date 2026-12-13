import { EventEmitter } from 'node:events';
import type { AppConfig } from '../config/index.js';
import { TerminalBridgeError } from '../utils/errors.js';
import { getLogger } from '../utils/logger.js';
import {
  TerminalSession,
  type CreateSessionOptions,
  type PendingApproval,
  type TerminalSessionSummary,
} from './terminal-session.js';

const SESSION_ID_REGEX = /^tb_[A-Za-z0-9_-]{12,64}$/;

interface IdempotencyEntry {
  sessionId: string;
  createdAt: number;
}

/**
 * Coordinates lifecycle, limits, lookup validation, and cleanup across all persistent PTY sessions.
 */
export class TerminalManager extends EventEmitter {
  readonly config: AppConfig;

  private readonly sessions = new Map<string, TerminalSession>();
  private readonly idempotencyCache = new Map<string, IdempotencyEntry>();
  private readonly logger = getLogger();
  private idleTimer: NodeJS.Timeout | null = null;

  constructor(config: AppConfig) {
    super();
    this.config = config;

    if (config.sessionIdleTimeoutMs > 0) {
      this.idleTimer = setInterval(() => this.sweepIdleSessions(), 30_000);
      this.idleTimer.unref();
    }
  }

  /**
   * Creates a new persistent PTY session or returns an existing one when matching an active idempotencyKey.
   */
  createSession(
    options: CreateSessionOptions & { idempotencyKey?: string } = {},
  ): TerminalSession {
    if (options.idempotencyKey) {
      const existingEntry = this.idempotencyCache.get(options.idempotencyKey);
      if (existingEntry && Date.now() - existingEntry.createdAt < 60_000) {
        const existingSession = this.sessions.get(existingEntry.sessionId);
        if (existingSession && existingSession.status !== 'closed') {
          return existingSession;
        }
      }
    }

    const activeCount = this.listSessions().filter((s) => s.status === 'running').length;
    if (activeCount >= this.config.maxSessions) {
      throw new TerminalBridgeError(
        'SESSION_LIMIT_REACHED',
        `Maximum concurrent terminal sessions (${this.config.maxSessions}) reached.`,
        429,
        { maxSessions: this.config.maxSessions, activeCount },
      );
    }

    const session = new TerminalSession(this.config, options);
    this.sessions.set(session.sessionId, session);

    if (options.idempotencyKey) {
      this.idempotencyCache.set(options.idempotencyKey, {
        sessionId: session.sessionId,
        createdAt: Date.now(),
      });
    }

    this.forwardSessionEvents(session);
    this.emit('session:created', session.getSummary());
    return session;
  }

  /**
   * Validates sessionId format and retrieves the matching session.
   */
  getSession(sessionId: string, requesterOwnerId?: string | null): TerminalSession {
    if (!sessionId || !SESSION_ID_REGEX.test(sessionId)) {
      throw new TerminalBridgeError(
        'INVALID_SESSION_ID',
        `Invalid session ID format: "${sessionId}".`,
        400,
        { sessionId },
      );
    }

    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new TerminalBridgeError(
        'SESSION_NOT_FOUND',
        `Terminal session "${sessionId}" was not found.`,
        404,
        { sessionId },
      );
    }

    session.assertOwner(requesterOwnerId);
    return session;
  }

  /**
   * Lists summaries for all managed sessions.
   */
  listSessions(): TerminalSessionSummary[] {
    return Array.from(this.sessions.values()).map((session) => session.getSummary());
  }

  /**
   * Terminates and removes an explicit terminal session.
   */
  closeSession(sessionId: string, requesterOwnerId?: string | null): TerminalSessionSummary {
    const session = this.getSession(sessionId, requesterOwnerId);
    const summary = session.getSummary();
    session.close();
    this.sessions.delete(sessionId);

    for (const [key, entry] of this.idempotencyCache.entries()) {
      if (entry.sessionId === sessionId) {
        this.idempotencyCache.delete(key);
      }
    }

    return {
      ...summary,
      status: 'closed',
    };
  }

  /**
   * Terminates all open PTY sessions and cleans up background timers.
   */
  closeAll(): void {
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }

    for (const session of this.sessions.values()) {
      try {
        session.close();
      } catch (err) {
        this.logger.warn(
          { sessionId: session.sessionId, err: err instanceof Error ? err.message : String(err) },
          'Failed to close session during shutdown',
        );
      }
    }
    this.sessions.clear();
    this.idempotencyCache.clear();
  }

  private forwardSessionEvents(session: TerminalSession): void {
    session.on('data', (payload) => this.emit('session:data', payload));
    session.on('exit', (payload) => this.emit('session:exit', payload));
    session.on('resize', (payload) => this.emit('session:resize', payload));
    session.on('clear', (payload) => this.emit('session:clear', payload));
    session.on('status', (payload) => this.emit('session:status', payload));
    session.on('approval_required', (payload: PendingApproval) =>
      this.emit('session:approval_required', payload),
    );
    session.on('approval_resolved', (payload) =>
      this.emit('session:approval_resolved', { sessionId: session.sessionId, ...payload }),
    );
    session.on('closed', (payload) => this.emit('session:closed', payload));
  }

  private sweepIdleSessions(): void {
    const timeout = this.config.sessionIdleTimeoutMs;
    if (timeout <= 0) return;

    const now = Date.now();
    for (const session of this.sessions.values()) {
      const lastActivityMs = Date.parse(session.getSummary().lastActivityAt);
      if (now - lastActivityMs > timeout && !session.isRendererConnected()) {
        this.logger.info({ sessionId: session.sessionId }, 'Closing idle terminal session');
        this.closeSession(session.sessionId);
      }
    }
  }
}
