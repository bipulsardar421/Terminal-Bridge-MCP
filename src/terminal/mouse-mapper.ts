import { z } from 'zod';
import type { MouseEncodingMode, MouseTrackingMode } from './vt-modes.js';

export const MOUSE_ACTIONS = [
  'click',
  'double_click',
  'triple_click',
  'right_click',
  'middle_click',
  'down',
  'up',
  'move',
  'drag',
  'scroll',
] as const;
export const MouseActionSchema = z.enum(MOUSE_ACTIONS);
export type MouseAction = z.infer<typeof MouseActionSchema>;

export const MOUSE_BUTTONS = ['left', 'middle', 'right'] as const;
export const MouseButtonSchema = z.enum(MOUSE_BUTTONS);
export type MouseButton = z.infer<typeof MouseButtonSchema>;

export const MOUSE_SCROLL_DIRECTIONS = ['up', 'down', 'left', 'right'] as const;
export const MouseScrollDirectionSchema = z.enum(MOUSE_SCROLL_DIRECTIONS);
export type MouseScrollDirection = z.infer<typeof MouseScrollDirectionSchema>;

export const MOUSE_MODIFIERS = ['ctrl', 'alt', 'shift'] as const;
export const MouseModifierSchema = z.enum(MOUSE_MODIFIERS);
export type MouseModifier = z.infer<typeof MouseModifierSchema>;

export interface EncodeMouseEventOptions {
  eventType: 'press' | 'release' | 'move' | 'wheel';
  button: MouseButton | 'none';
  col: number;
  row: number;
  pixelX?: number;
  pixelY?: number;
  scrollDirection?: MouseScrollDirection;
  modifiers?: MouseModifier[];
  encoding: MouseEncodingMode;
}

const BUTTON_CODE: Record<MouseButton | 'none', number> = {
  left: 0,
  middle: 1,
  right: 2,
  none: 3,
};

const WHEEL_CODE: Record<MouseScrollDirection, number> = {
  up: 64,
  down: 65,
  left: 66,
  right: 67,
};

function computeModifierBits(modifiers?: MouseModifier[]): number {
  if (!modifiers || modifiers.length === 0) return 0;
  let bits = 0;
  for (const mod of modifiers) {
    if (mod === 'shift') bits |= 4;
    else if (mod === 'alt') bits |= 8;
    else if (mod === 'ctrl') bits |= 16;
  }
  return bits;
}

/**
 * Checks whether a terminal's active mouse tracking mode accepts the given event type.
 */
export function isMouseEventTracked(
  tracking: MouseTrackingMode,
  eventType: 'press' | 'release' | 'move' | 'wheel',
  button: MouseButton | 'none',
): boolean {
  if (tracking === 'none') return false;
  if (tracking === 'x10') return eventType === 'press';
  if (tracking === 'vt200') return eventType === 'press' || eventType === 'release' || eventType === 'wheel';
  if (tracking === 'drag') {
    if (eventType === 'move') return button !== 'none';
    return true;
  }
  return true;
}

/**
 * Encodes a single terminal mouse event into VT escape bytes for the active encoding protocol.
 */
export function encodeMouseSequence(options: EncodeMouseEventOptions): string {
  const col = Math.max(1, Math.trunc(options.col));
  const row = Math.max(1, Math.trunc(options.row));
  const isSgrLike = options.encoding === 'sgr' || options.encoding === 'sgr_pixels';

  let cb: number;
  if (options.eventType === 'wheel') {
    cb = WHEEL_CODE[options.scrollDirection ?? 'up'];
  } else if (options.eventType === 'release' && !isSgrLike) {
    cb = 3;
  } else {
    cb = BUTTON_CODE[options.button];
  }

  if (options.eventType === 'move') {
    cb |= 32;
  }

  if (options.encoding !== 'x10' || options.eventType !== 'press') {
    cb |= computeModifierBits(options.modifiers);
  }

  if (options.encoding === 'sgr') {
    const suffix = options.eventType === 'release' ? 'm' : 'M';
    return `\x1b[<${cb};${col};${row}${suffix}`;
  }

  if (options.encoding === 'sgr_pixels') {
    const px = Math.max(1, Math.round(options.pixelX ?? col));
    const py = Math.max(1, Math.round(options.pixelY ?? row));
    const suffix = options.eventType === 'release' ? 'm' : 'M';
    return `\x1b[<${cb};${px};${py}${suffix}`;
  }

  if (options.encoding === 'urxvt') {
    return `\x1b[${32 + cb};${col};${row}M`;
  }

  if (options.encoding === 'utf8') {
    const c = Math.min(2015, col);
    const r = Math.min(2015, row);
    return `\x1b[M${String.fromCodePoint(32 + cb)}${String.fromCodePoint(32 + c)}${String.fromCodePoint(32 + r)}`;
  }

  const x10Col = Math.min(223, col);
  const x10Row = Math.min(223, row);
  return `\x1b[M${String.fromCharCode(32 + cb)}${String.fromCharCode(32 + x10Col)}${String.fromCharCode(32 + x10Row)}`;
}

/**
 * Encodes wheel scrolling in alternate-screen mode when mouse tracking is off (xterm alternateScroll).
 */
export function encodeAlternateScroll(
  direction: MouseScrollDirection,
  amount: number,
  applicationCursorKeys: boolean,
): string {
  const prefix = applicationCursorKeys ? '\x1bO' : '\x1b[';
  const suffixMap: Record<MouseScrollDirection, string> = {
    up: 'A',
    down: 'B',
    right: 'C',
    left: 'D',
  };
  const seq = `${prefix}${suffixMap[direction]}`;
  return seq.repeat(Math.max(1, Math.trunc(amount)));
}
