import type { ShellType } from '../config/index.js';
import type {
  CaptureScreenshotOptions,
  ScreenshotCaptureResult,
  ScreenshotManager,
  TerminalGridMetrics,
} from '../screenshot/screenshot-manager.js';
import type { KeyModifier, TerminalKey } from '../terminal/key-mapper.js';
import {
  dispatchTerminalMouse,
  type TerminalMouseParams,
  type TerminalMouseResult,
} from '../terminal/mouse-controller.js';
import type { TerminalReadOptions, TerminalReadResult } from '../terminal/terminal-buffer.js';
import type { TerminalManager } from '../terminal/terminal-manager.js';
import type {
  KeyboardInputOptions,
  KeyboardInputResult,
  TerminalSessionSummary,
} from '../terminal/terminal-session.js';
import { TerminalBridgeError } from '../utils/errors.js';

export interface CreateTerminalParams {
  shell?: ShellType;
  cwd?: string;
  cols?: number;
  rows?: number;
  env?: Record<string, string>;
  idempotencyKey?: string;
}

/**
 * Abstraction layer between MCP tools and either local managers or a remote TerminalBridge HTTP server.
 */
export interface TerminalBridgeBackend {
  createSession(params: CreateTerminalParams): Promise<TerminalSessionSummary>;
  listSessions(): Promise<TerminalSessionSummary[]>;
  write(
    sessionId: string,
    text: string,
    appendNewline?: boolean,
  ): Promise<{ bytesWritten: number; outputSeq: number }>;
  sendKey(
    sessionId: string,
    options: {
      key?: TerminalKey | string;
      modifiers?: KeyModifier[];
      rawSequence?: string;
      repeat?: number;
      respectApplicationCursor?: boolean;
    },
  ): Promise<{ sequenceSent: string; outputSeq: number }>;
  keyboard(sessionId: string, options: KeyboardInputOptions): Promise<KeyboardInputResult>;
  mouse(sessionId: string, options: TerminalMouseParams): Promise<TerminalMouseResult>;
  read(sessionId: string, options?: TerminalReadOptions): Promise<TerminalReadResult>;
  screenshot(
    sessionId: string | undefined,
    options?: CaptureScreenshotOptions,
  ): Promise<ScreenshotCaptureResult>;
  resize(sessionId: string, cols: number, rows: number): Promise<{ cols: number; rows: number }>;
  clear(sessionId: string): Promise<{ cleared: true; outputSeq: number }>;
  status(sessionId: string): Promise<TerminalSessionSummary>;
  close(sessionId: string): Promise<TerminalSessionSummary>;
}

/**
 * In-process backend interacting directly with TerminalManager and ScreenshotManager.
 */
export class LocalTerminalBridgeBackend implements TerminalBridgeBackend {
  constructor(
    private readonly terminalManager: TerminalManager,
    private readonly screenshotManager: ScreenshotManager,
  ) {}

  async createSession(params: CreateTerminalParams): Promise<TerminalSessionSummary> {
    const session = this.terminalManager.createSession(params);
    return session.getSummary();
  }

  async listSessions(): Promise<TerminalSessionSummary[]> {
    return this.terminalManager.listSessions();
  }

  async write(
    sessionId: string,
    text: string,
    appendNewline = false,
  ): Promise<{ bytesWritten: number; outputSeq: number }> {
    const session = this.terminalManager.getSession(sessionId);
    return session.write(text, { appendNewline });
  }

  async sendKey(
    sessionId: string,
    options: {
      key?: TerminalKey | string;
      modifiers?: KeyModifier[];
      rawSequence?: string;
      repeat?: number;
      respectApplicationCursor?: boolean;
    },
  ): Promise<{ sequenceSent: string; outputSeq: number }> {
    const session = this.terminalManager.getSession(sessionId);
    return session.sendKey(options);
  }

  async keyboard(sessionId: string, options: KeyboardInputOptions): Promise<KeyboardInputResult> {
    const session = this.terminalManager.getSession(sessionId);
    return session.sendKeyboard(options);
  }

  async mouse(sessionId: string, options: TerminalMouseParams): Promise<TerminalMouseResult> {
    return dispatchTerminalMouse(this.terminalManager, this.screenshotManager, sessionId, options);
  }

  async read(sessionId: string, options?: TerminalReadOptions): Promise<TerminalReadResult> {
    const session = this.terminalManager.getSession(sessionId);
    return session.read(options);
  }

  async screenshot(
    sessionId: string | undefined,
    options?: CaptureScreenshotOptions,
  ): Promise<ScreenshotCaptureResult> {
    const targetId = this.resolveTargetSessionId(sessionId);
    return this.screenshotManager.captureScreenshot(targetId, options);
  }

  async resize(
    sessionId: string,
    cols: number,
    rows: number,
  ): Promise<{ cols: number; rows: number }> {
    const session = this.terminalManager.getSession(sessionId);
    return session.resize(cols, rows);
  }

  async clear(sessionId: string): Promise<{ cleared: true; outputSeq: number }> {
    const session = this.terminalManager.getSession(sessionId);
    return session.clear();
  }

  async status(sessionId: string): Promise<TerminalSessionSummary> {
    const session = this.terminalManager.getSession(sessionId);
    return session.getSummary();
  }

  async close(sessionId: string): Promise<TerminalSessionSummary> {
    return this.terminalManager.closeSession(sessionId);
  }

  private resolveTargetSessionId(explicitId?: string): string {
    if (explicitId) return explicitId;

    const sessions = this.terminalManager.listSessions().filter((s) => s.status !== 'closed');
    if (sessions.length === 0) {
      throw new TerminalBridgeError(
        'SESSION_NOT_FOUND',
        'No active terminal sessions exist. Create one with terminal_create first.',
        404,
      );
    }
    if (sessions.length > 1) {
      throw new TerminalBridgeError(
        'INVALID_INPUT',
        `Multiple terminal sessions exist (${sessions.map((s) => s.sessionId).join(', ')}). Specify sessionId explicitly.`,
        400,
        { activeSessionIds: sessions.map((s) => s.sessionId) },
      );
    }
    return sessions[0].sessionId;
  }
}

/**
 * Authenticated HTTP client backend used when STDIO MCP connects to an already-running TerminalBridge server.
 */
export class RemoteHttpBridgeBackend implements TerminalBridgeBackend {
  private readonly baseUrl: string;

  constructor(
    baseUrl: string,
    private readonly authToken: string,
  ) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
  }

  async createSession(params: CreateTerminalParams): Promise<TerminalSessionSummary> {
    const res = await this.request<{ session: TerminalSessionSummary }>('/api/sessions', {
      method: 'POST',
      body: JSON.stringify(params),
    });
    return res.session;
  }

  async listSessions(): Promise<TerminalSessionSummary[]> {
    const res = await this.request<{ sessions: TerminalSessionSummary[] }>('/api/sessions');
    return res.sessions;
  }

  async write(
    sessionId: string,
    text: string,
    appendNewline = false,
  ): Promise<{ bytesWritten: number; outputSeq: number }> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/write`, {
      method: 'POST',
      body: JSON.stringify({ text, appendNewline }),
    });
  }

  async sendKey(
    sessionId: string,
    options: {
      key?: TerminalKey | string;
      modifiers?: KeyModifier[];
      rawSequence?: string;
      repeat?: number;
      respectApplicationCursor?: boolean;
    },
  ): Promise<{ sequenceSent: string; outputSeq: number }> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/key`, {
      method: 'POST',
      body: JSON.stringify(options),
    });
  }

  async keyboard(sessionId: string, options: KeyboardInputOptions): Promise<KeyboardInputResult> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/keyboard`, {
      method: 'POST',
      body: JSON.stringify(options),
    });
  }

  async mouse(sessionId: string, options: TerminalMouseParams): Promise<TerminalMouseResult> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/mouse`, {
      method: 'POST',
      body: JSON.stringify(options),
    });
  }

  async read(sessionId: string, options?: TerminalReadOptions): Promise<TerminalReadResult> {
    const qs = new URLSearchParams();
    if (options?.lines !== undefined) qs.set('lines', String(options.lines));
    if (options?.since !== undefined) qs.set('since', String(options.since));
    if (options?.includeAnsi !== undefined) qs.set('includeAnsi', String(options.includeAnsi));
    const query = qs.toString() ? `?${qs.toString()}` : '';
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/read${query}`);
  }

  async screenshot(
    sessionId: string | undefined,
    options?: CaptureScreenshotOptions,
  ): Promise<ScreenshotCaptureResult> {
    let targetId = sessionId;
    if (!targetId) {
      const sessions = (await this.listSessions()).filter((s) => s.status !== 'closed');
      if (sessions.length === 0) {
        throw new TerminalBridgeError('SESSION_NOT_FOUND', 'No active terminal sessions exist.', 404);
      }
      if (sessions.length > 1) {
        throw new TerminalBridgeError(
          'INVALID_INPUT',
          `Multiple terminal sessions exist (${sessions.map((s) => s.sessionId).join(', ')}). Specify sessionId explicitly.`,
          400,
        );
      }
      targetId = sessions[0].sessionId;
    }

    const res = await this.request<{
      sessionId: string;
      mimeType: 'image/png';
      base64: string;
      width: number;
      height: number;
      cols: number;
      rows: number;
      grid?: TerminalGridMetrics;
      timestamp: string;
      filePath?: string;
    }>(`/api/sessions/${encodeURIComponent(targetId)}/screenshot`, {
      method: 'POST',
      body: JSON.stringify(options ?? {}),
    });

    return {
      sessionId: res.sessionId,
      buffer: Buffer.from(res.base64, 'base64'),
      base64: res.base64,
      mimeType: res.mimeType,
      width: res.width,
      height: res.height,
      cols: res.cols,
      rows: res.rows,
      grid: res.grid,
      timestamp: res.timestamp,
      filePath: res.filePath,
    };
  }

  async resize(
    sessionId: string,
    cols: number,
    rows: number,
  ): Promise<{ cols: number; rows: number }> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/resize`, {
      method: 'POST',
      body: JSON.stringify({ cols, rows }),
    });
  }

  async clear(sessionId: string): Promise<{ cleared: true; outputSeq: number }> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/clear`, {
      method: 'POST',
    });
  }

  async status(sessionId: string): Promise<TerminalSessionSummary> {
    const res = await this.request<{ session: TerminalSessionSummary }>(
      `/api/sessions/${encodeURIComponent(sessionId)}`,
    );
    return res.session;
  }

  async close(sessionId: string): Promise<TerminalSessionSummary> {
    const res = await this.request<{ session: TerminalSessionSummary }>(
      `/api/sessions/${encodeURIComponent(sessionId)}`,
      { method: 'DELETE' },
    );
    return res.session;
  }

  private async request<T>(routePath: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers);
    if (init.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    if (this.authToken) {
      headers.set('Authorization', `Bearer ${this.authToken}`);
    }

    const response = await fetch(`${this.baseUrl}${routePath}`, {
      ...init,
      headers,
    });
    const body = (await response.json()) as Record<string, unknown>;
    if (!response.ok) {
      const errObj = body?.error as { code?: string; message?: string; details?: Record<string, unknown> } | undefined;
      throw new TerminalBridgeError(
        (errObj?.code as TerminalBridgeError['code']) || 'INTERNAL_ERROR',
        errObj?.message || `Remote request failed with HTTP ${response.status}`,
        response.status,
        errObj?.details,
      );
    }
    return body as T;
  }
}
