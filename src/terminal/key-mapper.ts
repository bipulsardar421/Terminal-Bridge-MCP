import { z } from 'zod';
import { TerminalBridgeError } from '../utils/errors.js';

export const SUPPORTED_KEYS = [
  'ENTER',
  'ESCAPE',
  'TAB',
  'BACKSPACE',
  'UP',
  'DOWN',
  'LEFT',
  'RIGHT',
  'HOME',
  'END',
  'PAGE_UP',
  'PAGE_DOWN',
  'CTRL_C',
  'CTRL_D',
  'CTRL_Z',
  'CTRL_L',
  'CTRL_A',
  'CTRL_E',
  'DELETE',
  'SPACE',
] as const;

export const TerminalKeySchema = z.enum(SUPPORTED_KEYS);
export type TerminalKey = z.infer<typeof TerminalKeySchema>;

const KEY_SEQUENCES: Record<TerminalKey, string> = {
  ENTER: '\r',
  ESCAPE: '\x1b',
  TAB: '\t',
  BACKSPACE: '\x7f',
  UP: '\x1b[A',
  DOWN: '\x1b[B',
  RIGHT: '\x1b[C',
  LEFT: '\x1b[D',
  HOME: '\x1b[H',
  END: '\x1b[F',
  PAGE_UP: '\x1b[5~',
  PAGE_DOWN: '\x1b[6~',
  CTRL_C: '\x03',
  CTRL_D: '\x04',
  CTRL_Z: '\x1a',
  CTRL_L: '\x0c',
  CTRL_A: '\x01',
  CTRL_E: '\x05',
  DELETE: '\x1b[3~',
  SPACE: ' ',
};

/**
 * Resolves a named special key or raw escape sequence into the exact PTY input bytes.
 */
export function resolveKeySequence(options: {
  key?: TerminalKey;
  rawSequence?: string;
  repeat?: number;
}): string {
  const repeat = options.repeat ?? 1;
  if (!Number.isInteger(repeat) || repeat < 1 || repeat > 100) {
    throw new TerminalBridgeError(
      'INVALID_INPUT',
      'Key repeat count must be an integer between 1 and 100.',
      400,
    );
  }

  let sequence: string | undefined;
  if (options.rawSequence !== undefined) {
    if (options.rawSequence.length === 0) {
      throw new TerminalBridgeError('INVALID_INPUT', 'rawSequence must not be empty.', 400);
    }
    sequence = options.rawSequence;
  } else if (options.key) {
    sequence = KEY_SEQUENCES[options.key];
  }

  if (!sequence) {
    throw new TerminalBridgeError(
      'INVALID_INPUT',
      'Either key or rawSequence must be provided.',
      400,
    );
  }

  return repeat === 1 ? sequence : sequence.repeat(repeat);
}
