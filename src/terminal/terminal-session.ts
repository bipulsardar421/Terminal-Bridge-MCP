import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import * as pty from 'node-pty';
import type { IPty } from 'node-pty';
import type { AppConfig, ShellType } from '../config/index.js';
import { TerminalBridgeError } from '../utils/errors.js';
import { getLogger } from '../utils/logger.js';
import {
  parseShortcut,
  resolveKeySequence,
  type KeyModifier,
  type TerminalKey,
} from './key-mapper.js';
import {
  encodeAlternateScroll,
  encodeMouseSequence,
  isMouseEventTracked,
  type MouseAction,
  type MouseButton,
  type MouseModifier,
  type MouseScrollDirection,
} from './mouse-mapper.js';
import { buildSessionEnv, resolveAndValidateCwd, resolveShell } from './shell-resolver.js';
import {
  TerminalBuffer,
  type ReplayEvent,
  type TerminalReadOptions,
  type TerminalReadResult,
} from './terminal-buffer.js';
import { VtModeTracker, type TerminalModesSnapshot } from './vt-modes.js';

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
  modes: TerminalModesSnapshot;
}

export type KeyboardAction = 'press' | 'type' | 'shortcut' | 'sequence';

export interface KeyboardSequenceStep {
  type: 'key' | 'shortcut' | 'text' | 'wait';
  key?: string;
  modifiers?: KeyModifier[];
  shortcut?: string;
  text?: string;
  rawSequence?: string;
  repeat?: number;
  delayMs?: number;
  ms?: number;
  pressEnter?: boolean;
}

export interface KeyboardInputOptions {
  action: KeyboardAction;
  key?: string;
  modifiers?: KeyModifier[];
  shortcut?: string;
  text?: string;
  rawSequence?: string;
  repeat?: number;
  delayMs?: number;
  pressEnter?: boolean;
  bracketedPaste?: boolean;
  respectApplicationCursor?: boolean;
  steps?: KeyboardSequenceStep[];
}

export interface KeyboardInputResult {
  action: KeyboardAction;
  bytesWritten: number;
  sequenceSent: string;
  stepsExecuted: number;
  outputSeq: number;
}

export interface PtyMouseInput {
  action: MouseAction;
  col: number;
  row: number;
  toCol?: number;
  toRow?: number;
  pixelX?: number;
  pixelY?: number;
  toPixelX?: number;
  toPixelY?: number;
  button?: MouseButton;
  modifiers?: MouseModifier[];
  scrollDirection?: MouseScrollDirection;
  scrollAmount?: number;
  forcePtyMouse?: boolean;
}

export interface PtyMouseResult {
  deliveredToPty: boolean;
  mode: 'pty_mouse' | 'alternate_scroll' | 'none';
  tracking: TerminalModesSnapshot['mouseTracking'];
  encoding: TerminalModesSnapshot['mouseEncoding'];
  sequences: string[];
  bytesWritten: number;
  col: number;
  row: number;
  toCol?: number;
  toRow?: number;
  outputSeq: number;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
  private readonly modeTracker = new VtModeTracker();
  private readonly logger = getLogger();
  private daCarry = '';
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
      const spawnOpts: pty.IWindowsPtyForkOptions = {
        name: 'xterm-256color',
        cols: this._cols,
        rows: this._rows,
        cwd: this.cwd,
        env,
        conptyInheritCursor: false,
        ...(process.platform === 'win32' && config.useConptyDll ? { useConptyDll: true } : {}),
      };
      try {
        this.ptyProcess = pty.spawn(resolvedShell.command, resolvedShell.args, spawnOpts);
      } catch (primaryErr) {
        if (spawnOpts.useConptyDll) {
          this.logger.warn(
            { err: primaryErr instanceof Error ? primaryErr.message : String(primaryErr) },
            'Spawning PTY with useConptyDll failed; falling back to default ConPTY',
          );
          delete spawnOpts.useConptyDll;
          this.ptyProcess = pty.spawn(resolvedShell.command, resolvedShell.args, spawnOpts);
        } else {
          throw primaryErr;
        }
      }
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
      this.assertCommandApproval(payload);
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
    key?: TerminalKey | string;
    modifiers?: KeyModifier[];
    rawSequence?: string;
    repeat?: number;
    respectApplicationCursor?: boolean;
  }): { sequenceSent: string; outputSeq: number } {
    this.assertWritable();
    const respectCursor = options.respectApplicationCursor ?? true;
    const sequence = resolveKeySequence({
      ...options,
      applicationCursorKeys: respectCursor ? this.modeTracker.getSnapshot().applicationCursorKeys : false,
    });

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
   * Executes virtual keyboard input (single key press, shortcut combo, timed typing, or multi-step sequence).
   */
  async sendKeyboard(options: KeyboardInputOptions): Promise<KeyboardInputResult> {
    this.assertWritable();
    const respectCursor = options.respectApplicationCursor ?? true;
    let bytesWritten = 0;
    let stepsExecuted = 0;
    const sentParts: string[] = [];

    const writeRaw = (data: string) => {
      this.assertWritable();
      this.ptyProcess.write(data);
      bytesWritten += Buffer.byteLength(data, 'utf8');
      sentParts.push(data);
      this._lastActivityAt = new Date().toISOString();
    };

    const runType = async (
      rawText: string,
      opts: { delayMs?: number; pressEnter?: boolean; bracketedPaste?: boolean } = {},
    ) => {
      const payload = opts.pressEnter ? `${rawText}\r` : rawText;
      if (this.config.requirePrivilegedApproval) {
        this.assertCommandApproval(payload);
      }

      if (opts.bracketedPaste) {
        writeRaw(`\x1b[200~${rawText}\x1b[201~`);
        if (opts.pressEnter) {
          if (opts.delayMs && opts.delayMs > 0) await sleepMs(opts.delayMs);
          writeRaw('\r');
        }
        return;
      }

      const delayMs = opts.delayMs ?? 0;
      if (delayMs > 0 && rawText.length > 1) {
        for (const ch of rawText) {
          writeRaw(ch);
          await sleepMs(delayMs);
        }
      } else if (rawText.length > 0) {
        writeRaw(rawText);
      }

      if (opts.pressEnter) {
        if (delayMs > 0) await sleepMs(delayMs);
        writeRaw('\r');
      }
    };

    const runKey = async (opts: {
      key?: string;
      modifiers?: KeyModifier[];
      rawSequence?: string;
      repeat?: number;
      delayMs?: number;
    }) => {
      const repeat = opts.repeat ?? 1;
      const delayMs = opts.delayMs ?? 0;
      const appCursor = respectCursor ? this.modeTracker.getSnapshot().applicationCursorKeys : false;

      if (delayMs > 0 && repeat > 1) {
        const single = resolveKeySequence({
          key: opts.key,
          modifiers: opts.modifiers,
          rawSequence: opts.rawSequence,
          repeat: 1,
          applicationCursorKeys: appCursor,
        });
        for (let i = 0; i < repeat; i += 1) {
          if (single === '\r' || single === '\x03') {
            this._pendingLine = '';
          } else if (this.config.requirePrivilegedApproval && single.length === 1) {
            this.trackPendingCommand(single);
          }
          writeRaw(single);
          if (i < repeat - 1) await sleepMs(delayMs);
        }
        return;
      }

      const seq = resolveKeySequence({
        key: opts.key,
        modifiers: opts.modifiers,
        rawSequence: opts.rawSequence,
        repeat,
        applicationCursorKeys: appCursor,
      });
      if (seq === '\r' || seq === '\x03') {
        this._pendingLine = '';
      }
      writeRaw(seq);
    };

    if (options.action === 'press') {
      await runKey({
        key: options.key,
        modifiers: options.modifiers,
        rawSequence: options.rawSequence,
        repeat: options.repeat,
        delayMs: options.delayMs,
      });
      stepsExecuted = 1;
    } else if (options.action === 'shortcut') {
      if (!options.shortcut) {
        throw new TerminalBridgeError('INVALID_INPUT', 'Provide "shortcut" for action="shortcut".', 400);
      }
      const parsed = parseShortcut(options.shortcut);
      await runKey({
        key: parsed.key,
        modifiers: parsed.modifiers,
        repeat: options.repeat,
        delayMs: options.delayMs,
      });
      stepsExecuted = 1;
    } else if (options.action === 'type') {
      if (options.text === undefined) {
        throw new TerminalBridgeError('INVALID_INPUT', 'Provide "text" for action="type".', 400);
      }
      await runType(options.text, {
        delayMs: options.delayMs,
        pressEnter: options.pressEnter,
        bracketedPaste: options.bracketedPaste,
      });
      stepsExecuted = 1;
    } else if (options.action === 'sequence') {
      const steps = options.steps ?? [];
      if (steps.length === 0) {
        throw new TerminalBridgeError('INVALID_INPUT', 'Provide non-empty "steps" for action="sequence".', 400);
      }
      for (const step of steps) {
        this.assertWritable();
        if (step.type === 'wait') {
          await sleepMs(Math.max(0, Math.min(5000, step.ms ?? 50)));
        } else if (step.type === 'text') {
          if (step.text === undefined) {
            throw new TerminalBridgeError('INVALID_INPUT', 'Sequence step type="text" requires "text".', 400);
          }
          await runType(step.text, {
            delayMs: step.delayMs ?? options.delayMs,
            pressEnter: step.pressEnter,
          });
        } else if (step.type === 'shortcut') {
          if (!step.shortcut) {
            throw new TerminalBridgeError('INVALID_INPUT', 'Sequence step type="shortcut" requires "shortcut".', 400);
          }
          const parsed = parseShortcut(step.shortcut);
          await runKey({
            key: parsed.key,
            modifiers: parsed.modifiers,
            repeat: step.repeat,
            delayMs: step.delayMs ?? options.delayMs,
          });
        } else {
          await runKey({
            key: step.key,
            modifiers: step.modifiers,
            rawSequence: step.rawSequence,
            repeat: step.repeat,
            delayMs: step.delayMs ?? options.delayMs,
          });
        }
        stepsExecuted += 1;
        if (options.delayMs && options.delayMs > 0 && step.type !== 'wait') {
          await sleepMs(options.delayMs);
        }
      }
    }

    return {
      action: options.action,
      bytesWritten,
      sequenceSent: JSON.stringify(sentParts.join('')),
      stepsExecuted,
      outputSeq: this.buffer.seq,
    };
  }

  /**
   * Sends terminal-scoped mouse events to the PTY when mouse tracking (or alternate scroll / forcePtyMouse) is active.
   */
  async sendPtyMouse(options: PtyMouseInput): Promise<PtyMouseResult> {
    this.assertWritable();
    const col = Math.max(1, Math.min(this._cols, Math.trunc(options.col)));
    const row = Math.max(1, Math.min(this._rows, Math.trunc(options.row)));
    const toCol =
      options.toCol !== undefined ? Math.max(1, Math.min(this._cols, Math.trunc(options.toCol))) : undefined;
    const toRow =
      options.toRow !== undefined ? Math.max(1, Math.min(this._rows, Math.trunc(options.toRow))) : undefined;

    const modes = this.modeTracker.getSnapshot();

    if (modes.mouseTracking === 'none' && !options.forcePtyMouse) {
      if (options.action === 'scroll' && modes.alternateScreen && modes.alternateScroll) {
        const seq = encodeAlternateScroll(
          options.scrollDirection ?? 'up',
          options.scrollAmount ?? 3,
          modes.applicationCursorKeys,
        );
        this.ptyProcess.write(seq);
        this._lastActivityAt = new Date().toISOString();
        return {
          deliveredToPty: true,
          mode: 'alternate_scroll',
          tracking: modes.mouseTracking,
          encoding: modes.mouseEncoding,
          sequences: [seq],
          bytesWritten: Buffer.byteLength(seq, 'utf8'),
          col,
          row,
          outputSeq: this.buffer.seq,
        };
      }

      return {
        deliveredToPty: false,
        mode: 'none',
        tracking: modes.mouseTracking,
        encoding: modes.mouseEncoding,
        sequences: [],
        bytesWritten: 0,
        col,
        row,
        toCol,
        toRow,
        outputSeq: this.buffer.seq,
      };
    }

    const effectiveTracking = modes.mouseTracking !== 'none' ? modes.mouseTracking : 'any';
    const effectiveEncoding = modes.mouseTracking !== 'none' ? modes.mouseEncoding : 'sgr';
    const button: MouseButton =
      options.action === 'right_click'
        ? 'right'
        : options.action === 'middle_click'
          ? 'middle'
          : (options.button ?? 'left');

    const sequences: string[] = [];
    const writeStep = async (seq: string, pauseMs = 0) => {
      if (!seq) return;
      this.assertWritable();
      this.ptyProcess.write(seq);
      sequences.push(seq);
      this._lastActivityAt = new Date().toISOString();
      if (pauseMs > 0) {
        await sleepMs(pauseMs);
      }
    };

    const emitSingleClick = async (pauseBetweenClicksMs = 0) => {
      const press = encodeMouseSequence({
        eventType: 'press',
        button,
        col,
        row,
        pixelX: options.pixelX,
        pixelY: options.pixelY,
        modifiers: options.modifiers,
        encoding: effectiveEncoding,
      });
      await writeStep(press);
      if (isMouseEventTracked(effectiveTracking, 'release', button)) {
        const release = encodeMouseSequence({
          eventType: 'release',
          button,
          col,
          row,
          pixelX: options.pixelX,
          pixelY: options.pixelY,
          modifiers: options.modifiers,
          encoding: effectiveEncoding,
        });
        await writeStep(release, pauseBetweenClicksMs);
      }
    };

    switch (options.action) {
      case 'click':
      case 'right_click':
      case 'middle_click':
        await emitSingleClick();
        break;
      case 'double_click':
        await emitSingleClick(15);
        await emitSingleClick();
        break;
      case 'triple_click':
        await emitSingleClick(15);
        await emitSingleClick(15);
        await emitSingleClick();
        break;
      case 'down':
        if (isMouseEventTracked(effectiveTracking, 'press', button)) {
          await writeStep(
            encodeMouseSequence({
              eventType: 'press',
              button,
              col,
              row,
              pixelX: options.pixelX,
              pixelY: options.pixelY,
              modifiers: options.modifiers,
              encoding: effectiveEncoding,
            }),
          );
        }
        break;
      case 'up':
        if (isMouseEventTracked(effectiveTracking, 'release', button)) {
          await writeStep(
            encodeMouseSequence({
              eventType: 'release',
              button,
              col,
              row,
              pixelX: options.pixelX,
              pixelY: options.pixelY,
              modifiers: options.modifiers,
              encoding: effectiveEncoding,
            }),
          );
        }
        break;
      case 'move': {
        const moveBtn: MouseButton | 'none' = options.button ?? 'none';
        if (isMouseEventTracked(effectiveTracking, 'move', moveBtn)) {
          await writeStep(
            encodeMouseSequence({
              eventType: 'move',
              button: moveBtn,
              col,
              row,
              pixelX: options.pixelX,
              pixelY: options.pixelY,
              modifiers: options.modifiers,
              encoding: effectiveEncoding,
            }),
          );
        }
        break;
      }
      case 'drag': {
        const endCol = toCol ?? col;
        const endRow = toRow ?? row;
        await writeStep(
          encodeMouseSequence({
            eventType: 'press',
            button,
            col,
            row,
            pixelX: options.pixelX,
            pixelY: options.pixelY,
            modifiers: options.modifiers,
            encoding: effectiveEncoding,
          }),
          10,
        );

        if (isMouseEventTracked(effectiveTracking, 'move', button)) {
          const distance = Math.max(Math.abs(endCol - col), Math.abs(endRow - row));
          const steps = Math.max(1, Math.min(8, distance));
          for (let s = 1; s <= steps; s += 1) {
            const t = s / steps;
            const stepCol = Math.round(col + (endCol - col) * t);
            const stepRow = Math.round(row + (endRow - row) * t);
            const stepPxX =
              options.pixelX !== undefined && options.toPixelX !== undefined
                ? Math.round(options.pixelX + (options.toPixelX - options.pixelX) * t)
                : undefined;
            const stepPxY =
              options.pixelY !== undefined && options.toPixelY !== undefined
                ? Math.round(options.pixelY + (options.toPixelY - options.pixelY) * t)
                : undefined;
            await writeStep(
              encodeMouseSequence({
                eventType: 'move',
                button,
                col: stepCol,
                row: stepRow,
                pixelX: stepPxX,
                pixelY: stepPxY,
                modifiers: options.modifiers,
                encoding: effectiveEncoding,
              }),
              8,
            );
          }
        }

        if (isMouseEventTracked(effectiveTracking, 'release', button)) {
          await writeStep(
            encodeMouseSequence({
              eventType: 'release',
              button,
              col: endCol,
              row: endRow,
              pixelX: options.toPixelX,
              pixelY: options.toPixelY,
              modifiers: options.modifiers,
              encoding: effectiveEncoding,
            }),
          );
        }
        break;
      }
      case 'scroll': {
        if (isMouseEventTracked(effectiveTracking, 'wheel', 'none')) {
          const count = Math.max(1, Math.min(50, Math.trunc(options.scrollAmount ?? 3)));
          for (let i = 0; i < count; i += 1) {
            await writeStep(
              encodeMouseSequence({
                eventType: 'wheel',
                button: 'none',
                col,
                row,
                pixelX: options.pixelX,
                pixelY: options.pixelY,
                scrollDirection: options.scrollDirection ?? 'up',
                modifiers: options.modifiers,
                encoding: effectiveEncoding,
              }),
            );
          }
        }
        break;
      }
    }

    const bytesWritten = sequences.reduce((sum, s) => sum + Buffer.byteLength(s, 'utf8'), 0);
    return {
      deliveredToPty: sequences.length > 0,
      mode: 'pty_mouse',
      tracking: effectiveTracking,
      encoding: effectiveEncoding,
      sequences,
      bytesWritten,
      col,
      row,
      toCol,
      toRow,
      outputSeq: this.buffer.seq,
    };
  }

  getModes(): TerminalModesSnapshot {
    return this.modeTracker.getSnapshot();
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
    this.daCarry = '';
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
      modes: this.modeTracker.getSnapshot(),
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
    this.daCarry = '';

    this.emit('closed', { sessionId: this.sessionId });
    this.logger.info({ sessionId: this.sessionId, pid: this.pid }, 'Closed PTY session');
  }

  private bindPtyEvents(): void {
    const dataDisposable = this.ptyProcess.onData((rawData) => {
      const { cleanedData, da1Count } = this.extractDa1Queries(rawData);
      if (da1Count > 0 && this._status === 'running') {
        try {
          this.ptyProcess.write('\x1b[?1;2c'.repeat(da1Count));
        } catch {
          // Ignore if PTY is already closing.
        }
      }
      if (!cleanedData) {
        return;
      }

      const nowIso = new Date().toISOString();
      this._lastActivityAt = nowIso;
      this._lastDataAt = Date.now();
      this._outputVersion += 1;
      this.modeTracker.feed(cleanedData);
      const seq = this.buffer.appendData(cleanedData, nowIso);
      this.emit('data', {
        sessionId: this.sessionId,
        data: cleanedData,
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

  assertWritable(): void {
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

  private assertCommandApproval(payload: string): void {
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

  private extractDa1Queries(chunk: string): { cleanedData: string; da1Count: number } {
    const combined = this.daCarry ? `${this.daCarry}${chunk}` : chunk;
    this.daCarry = '';

    let da1Count = 0;
    let cleaned = combined.replace(/\x1b\[0?c/g, () => {
      da1Count += 1;
      return '';
    });

    for (const suffix of ['\x1b[0', '\x1b[', '\x1b']) {
      if (cleaned.endsWith(suffix)) {
        this.daCarry = suffix;
        cleaned = cleaned.slice(0, -suffix.length);
        break;
      }
    }

    return { cleanedData: cleaned, da1Count };
  }

  private emitStatus(): void {
    this.emit('status', this.getSummary());
  }
}
