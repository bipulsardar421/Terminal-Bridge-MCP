import type { ScreenshotManager } from '../screenshot/screenshot-manager.js';
import { TerminalBridgeError } from '../utils/errors.js';
import type {
  MouseAction,
  MouseButton,
  MouseModifier,
  MouseScrollDirection,
} from './mouse-mapper.js';
import type { TerminalManager } from './terminal-manager.js';
import type { TerminalModesSnapshot } from './vt-modes.js';

export interface TerminalMouseParams {
  action: MouseAction;
  col?: number;
  row?: number;
  x?: number;
  y?: number;
  toCol?: number;
  toRow?: number;
  toX?: number;
  toY?: number;
  button?: MouseButton;
  modifiers?: MouseModifier[];
  scrollDirection?: MouseScrollDirection;
  scrollAmount?: number;
  forcePtyMouse?: boolean;
}

export interface TerminalMouseResult {
  sessionId: string;
  action: MouseAction;
  deliveredToPty: boolean;
  mode: 'pty_mouse' | 'alternate_scroll' | 'xterm_viewport' | 'none';
  tracking: TerminalModesSnapshot['mouseTracking'];
  encoding: TerminalModesSnapshot['mouseEncoding'];
  col: number;
  row: number;
  toCol?: number;
  toRow?: number;
  bytesWritten: number;
  sequencesSent: string[];
  outputSeq: number;
  renderer?: {
    selectedText?: string;
    lineText?: string;
    viewportY: number;
    baseY: number;
    atBottom?: boolean;
  };
  note?: string;
}

/**
 * Validates coordinates, resolves screenshot pixel coords via Playwright when needed,
 * and dispatches virtual mouse input either to the PTY or to the xterm.js viewport.
 */
export async function dispatchTerminalMouse(
  terminalManager: TerminalManager,
  screenshotManager: ScreenshotManager,
  sessionId: string,
  params: TerminalMouseParams,
): Promise<TerminalMouseResult> {
  const session = terminalManager.getSession(sessionId);
  session.assertWritable();

  const hasStartCells = params.col !== undefined && params.row !== undefined;
  const hasStartPixels = params.x !== undefined && params.y !== undefined;

  if (params.action !== 'scroll' && !hasStartCells && !hasStartPixels) {
    throw new TerminalBridgeError(
      'INVALID_INPUT',
      `Mouse action "${params.action}" requires either (col, row) or (x, y) coordinates.`,
      400,
    );
  }

  if (
    (params.col !== undefined && params.row === undefined) ||
    (params.col === undefined && params.row !== undefined)
  ) {
    throw new TerminalBridgeError('INVALID_INPUT', 'Provide both "col" and "row" together.', 400);
  }

  if (
    (params.x !== undefined && params.y === undefined) ||
    (params.x === undefined && params.y !== undefined)
  ) {
    throw new TerminalBridgeError('INVALID_INPUT', 'Provide both "x" and "y" together.', 400);
  }

  let col: number;
  let row: number;
  let screenPixelX: number | undefined;
  let screenPixelY: number | undefined;

  if (hasStartCells) {
    col = Math.max(1, Math.min(session.cols, Math.trunc(params.col!)));
    row = Math.max(1, Math.min(session.rows, Math.trunc(params.row!)));
  } else if (hasStartPixels) {
    const resolved = await screenshotManager.resolvePixelToCell(sessionId, params.x!, params.y!);
    col = resolved.col;
    row = resolved.row;
    screenPixelX = resolved.screenPixelX;
    screenPixelY = resolved.screenPixelY;
  } else {
    // Scroll without explicit coordinates defaults to terminal center.
    col = Math.max(1, Math.ceil(session.cols / 2));
    row = Math.max(1, Math.ceil(session.rows / 2));
  }

  let toCol: number | undefined;
  let toRow: number | undefined;
  let toScreenPixelX: number | undefined;
  let toScreenPixelY: number | undefined;

  if (params.action === 'drag') {
    if (
      (params.toCol !== undefined && params.toRow === undefined) ||
      (params.toCol === undefined && params.toRow !== undefined)
    ) {
      throw new TerminalBridgeError('INVALID_INPUT', 'Provide both "toCol" and "toRow" together.', 400);
    }
    if (
      (params.toX !== undefined && params.toY === undefined) ||
      (params.toX === undefined && params.toY !== undefined)
    ) {
      throw new TerminalBridgeError('INVALID_INPUT', 'Provide both "toX" and "toY" together.', 400);
    }
    const hasEndCells = params.toCol !== undefined && params.toRow !== undefined;
    const hasEndPixels = params.toX !== undefined && params.toY !== undefined;
    if (!hasEndCells && !hasEndPixels) {
      throw new TerminalBridgeError(
        'INVALID_INPUT',
        'Mouse action "drag" requires target (toCol, toRow) or (toX, toY) coordinates.',
        400,
      );
    }
    if (hasEndCells) {
      toCol = Math.max(1, Math.min(session.cols, Math.trunc(params.toCol!)));
      toRow = Math.max(1, Math.min(session.rows, Math.trunc(params.toRow!)));
    } else if (hasEndPixels) {
      const resolvedEnd = await screenshotManager.resolvePixelToCell(
        sessionId,
        params.toX!,
        params.toY!,
      );
      toCol = resolvedEnd.col;
      toRow = resolvedEnd.row;
      toScreenPixelX = resolvedEnd.screenPixelX;
      toScreenPixelY = resolvedEnd.screenPixelY;
    }
  }

  const ptyResult = await session.sendPtyMouse({
    action: params.action,
    col,
    row,
    toCol,
    toRow,
    pixelX: screenPixelX,
    pixelY: screenPixelY,
    toPixelX: toScreenPixelX,
    toPixelY: toScreenPixelY,
    button: params.button,
    modifiers: params.modifiers,
    scrollDirection: params.scrollDirection,
    scrollAmount: params.scrollAmount,
    forcePtyMouse: params.forcePtyMouse,
  });

  if (ptyResult.deliveredToPty) {
    return {
      sessionId,
      action: params.action,
      deliveredToPty: true,
      mode: ptyResult.mode,
      tracking: ptyResult.tracking,
      encoding: ptyResult.encoding,
      col: ptyResult.col,
      row: ptyResult.row,
      ...(ptyResult.toCol !== undefined ? { toCol: ptyResult.toCol, toRow: ptyResult.toRow } : {}),
      bytesWritten: ptyResult.bytesWritten,
      sequencesSent: ptyResult.sequences.map((seq) => JSON.stringify(seq)),
      outputSeq: ptyResult.outputSeq,
    };
  }

  const rendererOutcome = await screenshotManager.performNonTrackingMouse(sessionId, {
    action: params.action,
    col: ptyResult.col,
    row: ptyResult.row,
    toCol: ptyResult.toCol,
    toRow: ptyResult.toRow,
    scrollDirection: params.scrollDirection,
    scrollAmount: params.scrollAmount,
  });

  return {
    sessionId,
    action: params.action,
    deliveredToPty: false,
    mode: rendererOutcome ? 'xterm_viewport' : 'none',
    tracking: ptyResult.tracking,
    encoding: ptyResult.encoding,
    col: ptyResult.col,
    row: ptyResult.row,
    ...(ptyResult.toCol !== undefined ? { toCol: ptyResult.toCol, toRow: ptyResult.toRow } : {}),
    bytesWritten: 0,
    sequencesSent: [],
    outputSeq: ptyResult.outputSeq,
    ...(rendererOutcome ? { renderer: rendererOutcome } : {}),
    note: rendererOutcome
      ? 'Terminal mouse tracking is inactive; action was applied to the xterm.js viewport without injecting raw escape bytes into the shell.'
      : 'Terminal mouse tracking is inactive and no xterm.js renderer is connected.',
  };
}
