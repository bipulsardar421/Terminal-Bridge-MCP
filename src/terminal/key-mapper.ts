import { z } from 'zod';
import { TerminalBridgeError } from '../utils/errors.js';

export const SUPPORTED_KEYS = [
  'ENTER',
  'ESCAPE',
  'TAB',
  'SHIFT_TAB',
  'BACKSPACE',
  'INSERT',
  'UP',
  'DOWN',
  'LEFT',
  'RIGHT',
  'HOME',
  'END',
  'PAGE_UP',
  'PAGE_DOWN',
  'F1',
  'F2',
  'F3',
  'F4',
  'F5',
  'F6',
  'F7',
  'F8',
  'F9',
  'F10',
  'F11',
  'F12',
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

export const KEY_MODIFIERS = ['ctrl', 'alt', 'shift'] as const;
export const KeyModifierSchema = z.enum(KEY_MODIFIERS);
export type KeyModifier = z.infer<typeof KeyModifierSchema>;

const KEY_SEQUENCES: Record<TerminalKey, string> = {
  ENTER: '\r',
  ESCAPE: '\x1b',
  TAB: '\t',
  SHIFT_TAB: '\x1b[Z',
  BACKSPACE: '\x7f',
  INSERT: '\x1b[2~',
  UP: '\x1b[A',
  DOWN: '\x1b[B',
  RIGHT: '\x1b[C',
  LEFT: '\x1b[D',
  HOME: '\x1b[H',
  END: '\x1b[F',
  PAGE_UP: '\x1b[5~',
  PAGE_DOWN: '\x1b[6~',
  F1: '\x1bOP',
  F2: '\x1bOQ',
  F3: '\x1bOR',
  F4: '\x1bOS',
  F5: '\x1b[15~',
  F6: '\x1b[17~',
  F7: '\x1b[18~',
  F8: '\x1b[19~',
  F9: '\x1b[20~',
  F10: '\x1b[21~',
  F11: '\x1b[23~',
  F12: '\x1b[24~',
  CTRL_C: '\x03',
  CTRL_D: '\x04',
  CTRL_Z: '\x1a',
  CTRL_L: '\x0c',
  CTRL_A: '\x01',
  CTRL_E: '\x05',
  DELETE: '\x1b[3~',
  SPACE: ' ',
};

const CURSOR_LETTERS: Record<string, string> = {
  UP: 'A',
  DOWN: 'B',
  RIGHT: 'C',
  LEFT: 'D',
  HOME: 'H',
  END: 'F',
};

const SS3_FUNCTION_LETTERS: Record<string, string> = {
  F1: 'P',
  F2: 'Q',
  F3: 'R',
  F4: 'S',
};

const TILDE_CODES: Record<string, number> = {
  INSERT: 2,
  DELETE: 3,
  PAGE_UP: 5,
  PAGE_DOWN: 6,
  F5: 15,
  F6: 17,
  F7: 18,
  F8: 19,
  F9: 20,
  F10: 21,
  F11: 23,
  F12: 24,
};

const KEY_ALIASES: Record<string, string> = {
  RETURN: 'ENTER',
  ESC: 'ESCAPE',
  BS: 'BACKSPACE',
  DEL: 'DELETE',
  INS: 'INSERT',
  PGUP: 'PAGE_UP',
  PAGEUP: 'PAGE_UP',
  PGDN: 'PAGE_DOWN',
  PAGEDOWN: 'PAGE_DOWN',
  ARROWUP: 'UP',
  ARROWDOWN: 'DOWN',
  ARROWLEFT: 'LEFT',
  ARROWRIGHT: 'RIGHT',
  SPACEBAR: 'SPACE',
};

function computeXtermModifierParam(modifiers: Set<KeyModifier>): number {
  let mod = 1;
  if (modifiers.has('shift')) mod += 1;
  if (modifiers.has('alt')) mod += 2;
  if (modifiers.has('ctrl')) mod += 4;
  return mod;
}

function normalizeModifiers(modifiers?: KeyModifier[]): Set<KeyModifier> {
  return new Set(modifiers ?? []);
}

function resolveModifiedKey(
  rawKey: string,
  modifiers: Set<KeyModifier>,
  applicationCursorKeys = false,
): string {
  const upper = KEY_ALIASES[rawKey.toUpperCase()] ?? rawKey.toUpperCase();
  const hasAnyModifier = modifiers.size > 0;

  if (!hasAnyModifier && upper in KEY_SEQUENCES) {
    if (applicationCursorKeys && upper in CURSOR_LETTERS) {
      return `\x1bO${CURSOR_LETTERS[upper]}`;
    }
    return KEY_SEQUENCES[upper as TerminalKey];
  }

  if (upper.startsWith('CTRL_') && upper.length === 6) {
    const ch = upper.slice(5);
    if (ch >= 'A' && ch <= 'Z') {
      const ctrlByte = String.fromCharCode(ch.charCodeAt(0) - 64);
      return modifiers.has('alt') ? `\x1b${ctrlByte}` : ctrlByte;
    }
  }

  if (upper === 'TAB') {
    if (modifiers.has('shift')) {
      return modifiers.has('alt') ? '\x1b\x1b[Z' : '\x1b[Z';
    }
    return modifiers.has('alt') ? '\x1b\t' : '\t';
  }

  if (upper === 'ENTER') {
    return modifiers.has('alt') ? '\x1b\r' : '\r';
  }

  if (upper === 'ESCAPE') {
    return modifiers.has('alt') ? '\x1b\x1b' : '\x1b';
  }

  if (upper === 'BACKSPACE') {
    const base = modifiers.has('ctrl') ? '\x08' : '\x7f';
    return modifiers.has('alt') ? `\x1b${base}` : base;
  }

  if (upper === 'SPACE') {
    const base = modifiers.has('ctrl') ? '\x00' : ' ';
    return modifiers.has('alt') ? `\x1b${base}` : base;
  }

  if (upper in CURSOR_LETTERS) {
    const letter = CURSOR_LETTERS[upper];
    if (!hasAnyModifier) {
      return applicationCursorKeys ? `\x1bO${letter}` : `\x1b[${letter}`;
    }
    const modParam = computeXtermModifierParam(modifiers);
    return `\x1b[1;${modParam}${letter}`;
  }

  if (upper in SS3_FUNCTION_LETTERS) {
    const letter = SS3_FUNCTION_LETTERS[upper];
    if (!hasAnyModifier) return `\x1bO${letter}`;
    const modParam = computeXtermModifierParam(modifiers);
    return `\x1b[1;${modParam}${letter}`;
  }

  if (upper in TILDE_CODES) {
    const code = TILDE_CODES[upper];
    if (!hasAnyModifier) return `\x1b[${code}~`;
    const modParam = computeXtermModifierParam(modifiers);
    return `\x1b[${code};${modParam}~`;
  }

  // Single printable character with optional Ctrl/Alt/Shift
  if (rawKey.length === 1) {
    let ch = rawKey;
    if (modifiers.has('shift') && !modifiers.has('ctrl') && ch >= 'a' && ch <= 'z') {
      ch = ch.toUpperCase();
    }

    if (modifiers.has('ctrl')) {
      const lower = ch.toLowerCase();
      if (lower >= 'a' && lower <= 'z') {
        ch = String.fromCharCode(lower.charCodeAt(0) - 96);
      } else if (ch === '@' || ch === ' ') {
        ch = '\x00';
      } else if (ch === '[') {
        ch = '\x1b';
      } else if (ch === '\\') {
        ch = '\x1c';
      } else if (ch === ']') {
        ch = '\x1d';
      } else if (ch === '^') {
        ch = '\x1e';
      } else if (ch === '_') {
        ch = '\x1f';
      } else if (ch === '?') {
        ch = '\x7f';
      }
    }

    return modifiers.has('alt') ? `\x1b${ch}` : ch;
  }

  throw new TerminalBridgeError(
    'INVALID_INPUT',
    `Unsupported key "${rawKey}". Use a named special key (ENTER, TAB, F1-F12, arrows, etc.) or a single character.`,
    400,
  );
}

/**
 * Parses a human-readable shortcut string (e.g. "Ctrl+Shift+K", "Alt+Enter", "Shift+Tab", "F5")
 * into its key and modifier list.
 */
export function parseShortcut(shortcut: string): { key: string; modifiers: KeyModifier[] } {
  const trimmed = shortcut.trim();
  if (!trimmed) {
    throw new TerminalBridgeError('INVALID_INPUT', 'Shortcut string must not be empty.', 400);
  }

  // Handle trailing "+" as the literal plus key (e.g. "Ctrl++")
  const tokens = trimmed.endsWith('++')
    ? [...trimmed.slice(0, -2).split('+').filter(Boolean), '+']
    : trimmed === '+'
      ? ['+']
      : trimmed.split('+').map((part) => part.trim()).filter(Boolean);

  if (tokens.length === 0) {
    throw new TerminalBridgeError('INVALID_INPUT', `Invalid shortcut "${shortcut}".`, 400);
  }

  const modifiers: KeyModifier[] = [];
  const keyToken = tokens[tokens.length - 1];

  for (let i = 0; i < tokens.length - 1; i += 1) {
    const mod = tokens[i].toLowerCase();
    if (mod === 'ctrl' || mod === 'control' || mod === 'c') {
      if (!modifiers.includes('ctrl')) modifiers.push('ctrl');
    } else if (mod === 'alt' || mod === 'meta' || mod === 'option' || mod === 'm') {
      if (!modifiers.includes('alt')) modifiers.push('alt');
    } else if (mod === 'shift' || mod === 's') {
      if (!modifiers.includes('shift')) modifiers.push('shift');
    } else {
      throw new TerminalBridgeError(
        'INVALID_INPUT',
        `Unknown modifier "${tokens[i]}" in shortcut "${shortcut}". Supported modifiers: Ctrl, Alt, Shift.`,
        400,
      );
    }
  }

  return { key: keyToken, modifiers };
}

/**
 * Resolves a named special key, single character with modifiers, or raw escape sequence into PTY input bytes.
 */
export function resolveKeySequence(options: {
  key?: string;
  modifiers?: KeyModifier[];
  rawSequence?: string;
  repeat?: number;
  applicationCursorKeys?: boolean;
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
    sequence = resolveModifiedKey(
      options.key,
      normalizeModifiers(options.modifiers),
      options.applicationCursorKeys ?? false,
    );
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
