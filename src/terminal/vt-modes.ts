export type MouseTrackingMode = 'none' | 'x10' | 'vt200' | 'drag' | 'any';
export type MouseEncodingMode = 'x10' | 'utf8' | 'sgr' | 'urxvt' | 'sgr_pixels';

export interface TerminalModesSnapshot {
  applicationCursorKeys: boolean;
  applicationKeypad: boolean;
  bracketedPaste: boolean;
  insertMode: boolean;
  alternateScreen: boolean;
  alternateScroll: boolean;
  focusReporting: boolean;
  mouseTracking: MouseTrackingMode;
  mouseEncoding: MouseEncodingMode;
}

const MAX_PENDING_ESCAPE_BYTES = 64;

/**
 * Tracks terminal DEC private and ANSI modes emitted by PTY child processes
 * (mouse tracking, mouse encoding, DECCKM cursor keys, alternate screen, bracketed paste).
 */
export class VtModeTracker {
  private modes: TerminalModesSnapshot = {
    applicationCursorKeys: false,
    applicationKeypad: false,
    bracketedPaste: false,
    insertMode: false,
    alternateScreen: false,
    alternateScroll: true,
    focusReporting: false,
    mouseTracking: 'none',
    mouseEncoding: 'x10',
  };

  private pending = '';

  getSnapshot(): TerminalModesSnapshot {
    return { ...this.modes };
  }

  reset(): void {
    this.modes = {
      applicationCursorKeys: false,
      applicationKeypad: false,
      bracketedPaste: false,
      insertMode: false,
      alternateScreen: false,
      alternateScroll: true,
      focusReporting: false,
      mouseTracking: 'none',
      mouseEncoding: 'x10',
    };
    this.pending = '';
  }

  /**
   * Feeds a raw PTY output chunk and updates tracked terminal modes across chunk boundaries.
   */
  feed(chunk: string): void {
    if (!chunk) return;
    const data = this.pending ? `${this.pending}${chunk}` : chunk;
    this.pending = '';

    let i = 0;
    while (i < data.length) {
      const escIndex = data.indexOf('\x1b', i);
      if (escIndex === -1) {
        break;
      }

      if (escIndex + 1 >= data.length) {
        this.pending = data.slice(escIndex);
        break;
      }

      const next = data[escIndex + 1];
      if (next === 'c') {
        this.reset();
        i = escIndex + 2;
        continue;
      }

      if (next !== '[') {
        i = escIndex + 2;
        continue;
      }

      // Parse CSI sequence: ESC [ <intermediate/params> <final byte 0x40..0x7E>
      let end = escIndex + 2;
      while (end < data.length) {
        const code = data.charCodeAt(end);
        if (code >= 0x40 && code <= 0x7e) {
          break;
        }
        if (end - escIndex > MAX_PENDING_ESCAPE_BYTES) {
          break;
        }
        end += 1;
      }

      if (end >= data.length) {
        if (data.length - escIndex <= MAX_PENDING_ESCAPE_BYTES) {
          this.pending = data.slice(escIndex);
        }
        break;
      }

      const finalByte = data[end];
      if (end - escIndex <= MAX_PENDING_ESCAPE_BYTES && (finalByte === 'h' || finalByte === 'l')) {
        const body = data.slice(escIndex + 2, end);
        const enable = finalByte === 'h';
        if (body.startsWith('?')) {
          this.applyPrivateModes(body.slice(1), enable);
        } else {
          this.applyStandardModes(body, enable);
        }
      }

      i = end + 1;
    }
  }

  private applyStandardModes(paramsRaw: string, enable: boolean): void {
    for (const part of paramsRaw.split(';')) {
      const code = Number.parseInt(part, 10);
      if (code === 4) {
        this.modes.insertMode = enable;
      }
    }
  }

  private applyPrivateModes(paramsRaw: string, enable: boolean): void {
    for (const part of paramsRaw.split(';')) {
      const code = Number.parseInt(part, 10);
      if (Number.isNaN(code)) continue;

      switch (code) {
        case 1:
          this.modes.applicationCursorKeys = enable;
          break;
        case 9:
          this.modes.mouseTracking = enable ? 'x10' : 'none';
          break;
        case 47:
        case 1047:
        case 1049:
          this.modes.alternateScreen = enable;
          break;
        case 66:
          this.modes.applicationKeypad = enable;
          break;
        case 1000:
          this.modes.mouseTracking = enable ? 'vt200' : 'none';
          break;
        case 1002:
          this.modes.mouseTracking = enable ? 'drag' : 'none';
          break;
        case 1003:
          this.modes.mouseTracking = enable ? 'any' : 'none';
          break;
        case 1004:
          this.modes.focusReporting = enable;
          break;
        case 1005:
          this.modes.mouseEncoding = enable ? 'utf8' : 'x10';
          break;
        case 1006:
          this.modes.mouseEncoding = enable ? 'sgr' : 'x10';
          break;
        case 1007:
          this.modes.alternateScroll = enable;
          break;
        case 1015:
          this.modes.mouseEncoding = enable ? 'urxvt' : 'x10';
          break;
        case 1016:
          this.modes.mouseEncoding = enable ? 'sgr_pixels' : 'x10';
          break;
        case 2004:
          this.modes.bracketedPaste = enable;
          break;
        default:
          break;
      }
    }
  }
}
