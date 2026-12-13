import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import * as pty from 'node-pty';
import type { IPty } from 'node-pty';
import type { AppConfig, ShellType } from '../config/index.js';
import { TerminalBridgeError } from '../utils/errors.js';
import { getLogger } from '../utils/logger.js';
import { resolveKeySequence, type TerminalKey } from './key-mapper.js';
import { buildSessionEnv, resolveAndValidateCwd, resolveShell } from './shell-resolver.js';
import {
  TerminalBuffer,
  type ReplayEvent,
  type TerminalReadOptions,
  type TerminalReadResult,
} from './terminal-buffer.js';

export type SessionStatus = 'running' | 'exited' | 'error' | 'closed';

export interface PendingApproval {
  id: string;
  sessionId: string;
  command: string;
  reason: string;
  createdAt: string;
}

export interface CreateSessionOptions {
  shell?: ShellType;
  cwd?: string;
  cols?: number;
  rows?: number;
  env?: Record<string, string>;
  ownerId?: string;
}

export interface TerminalSessionSummary {
  sessionId: string;
  shell: ShellType;
  executable: string;
  cwd: string;
  pid: number;
  cols: number;
  rows: number;
  createdAt: string;
  lastActivityAt: string;
  status: SessionStatus;
  exitCode: number | null;
  exitSignal: number | null;
  errorMessage: string | null;
  rendererConnected: boolean;
  browserClientCount: number;
  playwrightRendererConnected: boolean;
  outputSeq: number;
  pendingApprovalCount: number;
}

const PRIVILEGED_PATTERNS: Array<{ regex: RegExp; reason: string }> = [
  { regex: /(?:^|\s|;|&|\|)rm\s+-[^\n]*r[^\n]*f|(?:^|\s)rm\s+-[^\n]*f[^\n]*r/i, reason: 'Recursive forced file deletion (rm -rf)' },
  { regex: /remove-item\b[^\n]*(?:-recurse|-force)/i, reason: 'PowerShell recursive/forced Remove-Item' },
  { regex: /(?:^|\s|;|&)(?:del|erase)\s+\/[^\n]*[sq]/i, reason: 'Windows recursive/quiet file deletion' },
  { regex: /(?:^|\s|;|&)(?:rmdir|rd)\s+\/s/i, reason: 'Windows recursive directory removal' },
  { regex: /\b(?:format-volume|format\s+[a-z]:|diskpart|bcdedit|cipher\s+\/w)\b/i, reason: 'Disk/boot/wipe administration command' },
  { regex: /\b(?:shutdown|restart-computer|stop-computer)\b/i, reason: 'System shutdown or reboot command' },
  { regex: /\breg\s+(?:delete|add)\b/i, reason: 'Windows Registry modification command' },
  { regex: /\b(?:net\s+user|net\s+localgroup|sc\s+delete|sc\s+config)\b/i, reason: 'Account or Windows service modification' },
  { regex: /\b(?:sudo|su\s+-|mkfs|dd\s+if=)\b/i, reason: 'Privileged Linux/WSL administration command' },
];

/**
 * Checks whether input text contains potentially destructive or privileged commands.
 */
export function detectPrivilegedCommand(input: string): { matched: boolean; reason?: string } {
  for (const rule of PRIVILEGED_PATTERNS) {
    if (rule.regex.test(input)) {
      return { matched: true, reason: rule.reason };
    }
  }
  return { matched: false };
}

/**
 * Wraps a single persistent node-pty terminal process and its bounded output buffer.
 */
export class TerminalSession extends EventEmitter {
  readonly sessionId: string;
  readonly shell: ShellType;
  readonly executable: string;
  readonly cwd: string;
  readonly pid: number;
  readonly createdAt: string;
  readonly ownerId: string | null;

  private readonly config: AppConfig;
  private readonly ptyProcess: IPty;
  private readonly buffer: TerminalBuffer;
  private readonly logger = getLogger();
  private readonly browserClients = new Set<string>();
  private readonly pendingApprovals = new Map<string, PendingApproval>();
  private readonly disposables: Array<{ dispose(): void }> = [];

  private _cols: number;
  private _rows: number;
  private _status: SessionStatus = 'running';
  private _exitCode: number | null = null;
  private _exitSignal: number | null = null;
  private _errorMessage: string | null = null;
  private _lastActivityAt: string;
  private _lastDataAt = Date.now();
  private _outputVersion = 0;
  private _playwrightConnected = false;
  private _pendingLine = '';

  constructor(config: AppConfig, options: CreateSessionOptions = {}) {
    super();
    this.config = config;
    this.sessionId = `tb_${crypto.randomBytes(12).toString('base64url')}`;
    this.shell = options.shell ?? config.defaultShell;
    this.ownerId = options.ownerId ?? null;
    this._cols = options.cols ?? config.defaultCols;
    this._rows = options.rows ?? config.defaultRows;
    this.createdAt = new Date().toISOString();
    this._lastActivityAt = this.createdAt;

    const resolvedShell = resolveShell(this.shell, config);
    this.executable = resolvedShell.command;
    this.cwd = resolveAndValidateCwd(options.cwd, config);
    const env = buildSessionEnv(options.env);

    this.buffer = new TerminalBuffer({
      maxBytes: config.maxBufferBytes,
      maxLines: config.maxBufferLines,
    });

    try {
      this.ptyProcess = pty.spawn(resolvedShell.command, resolvedShell.args, {
        name: 'xterm-256color',
        cols: this._cols,
        rows: this._rows,
        cwd: this.cwd,
        env,
        conptyInheritCursor: false,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new TerminalBridgeError(
        'INTERNAL_ERROR',
        `Failed to spawn ${this.shell} PTY process: ${message}`,
        500,
        { shell: this.shell, cwd: this.cwd },
      );
    }

    this.pid = this.ptyProcess.pid;
    this.bindPtyEvents();

    this.logger.info(
      {
        sessionId: this.sessionId,
        shell: this.shell,
        pid: this.pid,
        cwd: this.cwd,
        cols: this._cols,
        rows: this._rows,
      },
      'Spawned PTY session',
    );
  }

  get cols(): number {
    return this._cols;
  }

  get rows(): number {
    return this._rows;
  }

  get status(): SessionStatus {
    return this._status;
  }

  get outputVersion(): number {
    return this._outputVersion;
  }

  get lastDataAt(): number {
    return this._lastDataAt;
  }

  get isActive(): boolean {
    return this._status === 'running';
  }

  /**
   * Verifies optional ownership checks when a caller specifies an ownerId.
   */
  assertOwner(requesterOwnerId?: string | null): void {
    if (this.ownerId && requesterOwnerId && this.ownerId !== requesterOwnerId) {
      throw new TerminalBridgeError(
        'FORBIDDEN',
        `Caller is not authorized to access session "${this.sessionId}".`,
        403,
      );
    }
  }

  /**
   * Writes raw text or command input into the PTY process.
   * Respects requirePrivilegedApproval when enabled in configuration.
   */
  write(
    text: string,
    options: { appendNewline?: boolean; bypassApproval?: boolean } = {},
  ): { bytesWritten: number; outputSeq: number } {
    this.assertWritable();

    const newline = options.appendNewline ? '\r' : '';
    const payload = `${text}${newline}`;

    if (this.config.requirePrivilegedApproval && !options.bypassApproval) {
      const candidate = this.trackPendingCommand(payload);
      const check = detectPrivilegedCommand(candidate);
      if (check.matched) {
        const approval: PendingApproval = {
          id: `apr_${crypto.randomBytes(8).toString('hex')}`,
          sessionId: this.sessionId,
          command: candidate.trim() || payload,
          reason: check.reason ?? 'Potentially destructive or privileged command',
          createdAt: new Date().toISOString(),
        };
        this.pendingApprovals.set(approval.id, approval);
        this.emit('approval_required', approval);
        throw new TerminalBridgeError(
          'PRIVILEGED_APPROVAL_REQUIRED',
          `Command requires user approval (${approval.reason}). Approval ID: ${approval.id}`,
          403,
          { approval },
        );
      }
    }

    this.ptyProcess.write(payload);
    this._lastActivityAt = new Date().toISOString();
    return {
      bytesWritten: Buffer.byteLength(payload, 'utf8'),
      outputSeq: this.buffer.seq,
    };
  }

  /**
   * Sends a mapped special key or raw escape sequence to the PTY process.
   */
  sendKey(options: {
    key?: TerminalKey;
    rawSequence?: string;
    repeat?: number;
  }): { sequenceSent: string; outputSeq: number } {
    this.assertWritable();
    const sequence = resolveKeySequence(options);

    if (sequence === '\r' || sequence === '\x03') {
      this._pendingLine = '';
    }

    this.ptyProcess.write(sequence);
    this._lastActivityAt = new Date().toISOString();
    return {
      sequenceSent: JSON.stringify(sequence),
      outputSeq: this.buffer.seq,
    };
  }

  /**
   * Resizes the underlying PTY and records the resize event in the replay log.
   */
  resize(cols: number, rows: number): { cols: number; rows: number } {
    this.assertWritable();
    const nextCols = Math.max(20, Math.min(400, Math.trunc(cols)));
    const nextRows = Math.max(5, Math.min(150, Math.trunc(rows)));

    try {
      this.ptyProcess.resize(nextCols, nextRows);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new TerminalBridgeError('SESSION_EXITED', `Unable to resize PTY: ${message}`, 409);
    }

    this._cols = nextCols;
    this._rows = nextRows;
    this._lastActivityAt = new Date().toISOString();
    this._outputVersion += 1;
    this.buffer.appendResize(nextCols, nextRows);
    this.emit('resize', { sessionId: this.sessionId, cols: nextCols, rows: nextRows });
    this.emitStatus();
    return { cols: nextCols, rows: nextRows };
  }

  /**
   * Clears the terminal display via VT control sequences and ConPTY clear().
   */
  clear(): { cleared: true; outputSeq: number } {
    this.assertWritable();
    this.buffer.clear();
    try {
      this.ptyProcess.clear();
    } catch {
      // Ignore if ConPTY clear is unavailable on current platform.
    }
    this.ptyProcess.write('\x1b[2J\x1b[3J\x1b[H');
    this._lastActivityAt = new Date().toISOString();
    this._outputVersion += 1;
    this.emit('clear', { sessionId: this.sessionId });
    return { cleared: true, outputSeq: this.buffer.seq };
  }

  /**
   * Reads recent bounded output from the session buffer.
   */
  read(options?: TerminalReadOptions): TerminalReadResult {
    return this.buffer.read(options);
  }

  /**
   * Returns ordered replay events for a newly attached xterm.js renderer.
   */
  getReplayEvents(): ReplayEvent[] {
    return this.buffer.getReplayEvents();
  }

  /**
   * Approves and executes a previously blocked privileged command.
   */
  approvePendingInput(approvalId: string): PendingApproval {
    const approval = this.pendingApprovals.get(approvalId);
    if (!approval) {
      throw new TerminalBridgeError(
        'INVALID_INPUT',
        `Approval request "${approvalId}" not found.`,
        404,
      );
    }
    this.pendingApprovals.delete(approvalId);
    this.write(approval.command, { appendNewline: true, bypassApproval: true });
    this.emit('approval_resolved', { approvalId, approved: true });
    return approval;
  }

  /**
   * Rejects a pending privileged command without executing it.
   */
  rejectPendingInput(approvalId: string): PendingApproval {
    const approval = this.pendingApprovals.get(approvalId);
    if (!approval) {
      throw new TerminalBridgeError(
        'INVALID_INPUT',
        `Approval request "${approvalId}" not found.`,
        404,
      );
    }
    this.pendingApprovals.delete(approvalId);
    this.emit('approval_resolved', { approvalId, approved: false });
    return approval;
  }

  getPendingApprovals(): PendingApproval[] {
    return Array.from(this.pendingApprovals.values());
  }

  attachBrowserClient(socketId: string): void {
    this.browserClients.add(socketId);
    this.emitStatus();
  }

  detachBrowserClient(socketId: string): void {
    this.browserClients.delete(socketId);
    this.emitStatus();
  }

  setPlaywrightConnected(connected: boolean): void {
    if (this._playwrightConnected !== connected) {
      this._playwrightConnected = connected;
      this.emitStatus();
    }
  }

  isRendererConnected(): boolean {
    return this.browserClients.size > 0 || this._playwrightConnected;
  }

  /**
   * Returns sanitized session metadata (never includes environment secrets).
   */
  getSummary(): TerminalSessionSummary {
    return {
      sessionId: this.sessionId,
      shell: this.shell,
      executable: this.executable,
      cwd: this.cwd,
      pid: this.pid,
      cols: this._cols,
      rows: this._rows,
      createdAt: this.createdAt,
      lastActivityAt: this._lastActivityAt,
      status: this._status,
      exitCode: this._exitCode,
      exitSignal: this._exitSignal,
      errorMessage: this._errorMessage,
      rendererConnected: this.isRendererConnected(),
      browserClientCount: this.browserClients.size,
      playwrightRendererConnected: this._playwrightConnected,
      outputSeq: this.buffer.seq,
      pendingApprovalCount: this.pendingApprovals.size,
    };
  }

  /**
   * Terminates the PTY process (if still running) and releases listeners.
   */
  close(): void {
    if (this._status === 'closed') {
      return;
    }

    const wasRunning = this._status === 'running';
    this._status = 'closed';

    if (wasRunning) {
      try {
        // node-pty throws on Windows if any signal argument is supplied to kill().
        this.ptyProcess.kill();
      } catch (err) {
        this.logger.warn(
          { sessionId: this.sessionId, err: err instanceof Error ? err.message : String(err) },
          'Error killing PTY process during close',
        );
      }
    }

    for (const disposable of this.disposables) {
      try {
        disposable.dispose();
      } catch {
        // Ignore disposal failures.
      }
    }
    this.disposables.length = 0;
    this.pendingApprovals.clear();
    this.browserClients.clear();
    this._playwrightConnected = false;

    this.emit('closed', { sessionId: this.sessionId });
    this.logger.info({ sessionId: this.sessionId, pid: this.pid }, 'Closed PTY session');
  }

  private bindPtyEvents(): void {
    const dataDisposable = this.ptyProcess.onData((data) => {
      const nowIso = new Date().toISOString();
      this._lastActivityAt = nowIso;
      this._lastDataAt = Date.now();
      this._outputVersion += 1;
      const seq = this.buffer.appendData(data, nowIso);
      this.emit('data', {
        sessionId: this.sessionId,
        data,
        seq,
        timestamp: nowIso,
      });
    });

    const exitDisposable = this.ptyProcess.onExit(({ exitCode, signal }) => {
      if (this._status === 'closed') {
        return;
      }
      this._status = 'exited';
      this._exitCode = exitCode;
      this._exitSignal = signal ?? null;
      this._lastActivityAt = new Date().toISOString();
      this._outputVersion += 1;

      this.logger.info(
        { sessionId: this.sessionId, pid: this.pid, exitCode, signal },
        'PTY process exited',
      );
      this.emit('exit', {
        sessionId: this.sessionId,
        exitCode,
        signal: signal ?? null,
      });
      this.emitStatus();
    });

    this.disposables.push(dataDisposable, exitDisposable);
  }

  private assertWritable(): void {
    if (this._status === 'closed') {
      throw new TerminalBridgeError(
        'SESSION_CLOSED',
        `Session "${this.sessionId}" has been closed.`,
        410,
      );
    }
    if (this._status === 'exited') {
      throw new TerminalBridgeError(
        'SESSION_EXITED',
        `Session "${this.sessionId}" process already exited with code ${this._exitCode ?? 'unknown'}.`,
        409,
        { exitCode: this._exitCode },
      );
    }
    if (this._status === 'error') {
      throw new TerminalBridgeError(
        'SESSION_EXITED',
        `Session "${this.sessionId}" is in an error state: ${this._errorMessage ?? 'unknown error'}.`,
        500,
      );
    }
  }

  private trackPendingCommand(payload: string): string {
    const combined = `${this._pendingLine}${payload}`;
    if (payload.includes('\r') || payload.includes('\n')) {
      this._pendingLine = '';
      return combined;
    }
    if (payload.includes('\x03') || payload.includes('\x15')) {
      this._pendingLine = '';
      return payload;
    }
    this._pendingLine = combined.slice(-1024);
    return combined;
  }

  private emitStatus(): void {
    this.emit('status', this.getSummary());
  }
}
