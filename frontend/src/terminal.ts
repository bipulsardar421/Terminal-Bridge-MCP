import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { WebglAddon } from '@xterm/addon-webgl';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import type { ReplayEvent } from './socket.js';

export interface TerminalGridMetrics {
  cols: number;
  rows: number;
  targetWidth: number;
  targetHeight: number;
  screenOffsetX: number;
  screenOffsetY: number;
  screenWidth: number;
  screenHeight: number;
  cellWidth: number;
  cellHeight: number;
  deviceScaleFactor: number;
}

export interface TerminalViewOptions {
  cols?: number;
  rows?: number;
  disableStdin?: boolean;
  useWebgl?: boolean;
  onData?: (data: string) => void;
  onResize?: (dims: { cols: number; rows: number }) => void;
}

/**
 * Wraps @xterm/xterm with tracked write completion promises, fit/resize helpers,
 * clipboard support, and optional WebGL acceleration.
 */
export class TerminalView {
  readonly terminal: Terminal;
  private readonly fitAddon: FitAddon;
  private webglAddon: WebglAddon | null = null;
  private pendingWrites = 0;
  private idleWaiters: Array<() => void> = [];
  private suppressResizeEmit = false;

  constructor(container: HTMLElement, options: TerminalViewOptions = {}) {
    this.terminal = new Terminal({
      cols: options.cols ?? 120,
      rows: options.rows ?? 36,
      cursorBlink: !options.disableStdin,
      cursorStyle: 'block',
      cursorInactiveStyle: 'block',
      disableStdin: options.disableStdin ?? false,
      scrollback: 5000,
      fontFamily: "'Cascadia Mono', 'Consolas', 'Courier New', monospace",
      fontSize: 14,
      lineHeight: 1.15,
      drawBoldTextInBrightColors: true,
      allowProposedApi: false,
      theme: {
        background: '#090d12',
        foreground: '#e6edf3',
        cursor: '#58a6ff',
        cursorAccent: '#090d12',
        selectionBackground: 'rgba(56, 139, 253, 0.35)',
        black: '#484f58',
        red: '#ff7b72',
        green: '#3fb950',
        yellow: '#d29922',
        blue: '#58a6ff',
        magenta: '#bc8cff',
        cyan: '#39c5cf',
        white: '#b1bac4',
        brightBlack: '#6e7681',
        brightRed: '#ffa198',
        brightGreen: '#56d364',
        brightYellow: '#e3b341',
        brightBlue: '#79c0ff',
        brightMagenta: '#d2a8ff',
        brightCyan: '#56d4dd',
        brightWhite: '#f0f6fc',
      },
    });

    this.fitAddon = new FitAddon();
    this.terminal.loadAddon(this.fitAddon);
    this.terminal.loadAddon(new WebLinksAddon());
    this.terminal.open(container);

    if (options.useWebgl) {
      try {
        const webgl = new WebglAddon(true);
        webgl.onContextLoss(() => {
          webgl.dispose();
          this.webglAddon = null;
        });
        this.terminal.loadAddon(webgl);
        this.webglAddon = webgl;
      } catch {
        this.webglAddon = null;
      }
    }

    if (options.onData) {
      this.terminal.onData(options.onData);
    }

    if (options.onResize) {
      this.terminal.onResize((dims) => {
        if (!this.suppressResizeEmit) {
          options.onResize?.(dims);
        }
      });
    }

    // Standard Windows copy/paste keyboard shortcuts inside xterm.js.
    this.terminal.attachCustomKeyEventHandler((event) => {
      if (event.type !== 'keydown') return true;
      if (event.ctrlKey && event.shiftKey && event.code === 'KeyC') {
        const sel = this.terminal.getSelection();
        if (sel) {
          void navigator.clipboard?.writeText(sel);
        }
        return false;
      }
      if (event.ctrlKey && event.shiftKey && event.code === 'KeyV') {
        void navigator.clipboard?.readText().then((text) => {
          if (text) this.terminal.paste(text);
        });
        return false;
      }
      return true;
    });
  }

  write(data: string): Promise<void> {
    if (!data) return Promise.resolve();
    this.pendingWrites += 1;
    return new Promise((resolve) => {
      this.terminal.write(data, () => {
        this.pendingWrites = Math.max(0, this.pendingWrites - 1);
        this.flushIdleWaiters();
        resolve();
      });
    });
  }

  resetAndReplay(events: ReplayEvent[], targetCols: number, targetRows: number): Promise<void> {
    this.terminal.reset();
    this.setDimensions(targetCols, targetRows);
    const promises: Array<Promise<void>> = [];

    for (const evt of events) {
      if (evt.type === 'resize') {
        this.setDimensions(evt.cols, evt.rows);
      } else if (evt.data) {
        promises.push(this.write(evt.data));
      }
    }

    this.setDimensions(targetCols, targetRows);
    return Promise.all(promises).then(() => undefined);
  }

  setDimensions(cols: number, rows: number): void {
    if (this.terminal.cols === cols && this.terminal.rows === rows) return;
    this.suppressResizeEmit = true;
    try {
      this.terminal.resize(cols, rows);
    } finally {
      this.suppressResizeEmit = false;
    }
  }

  fit(): { cols: number; rows: number } | null {
    const proposed = this.fitAddon.proposeDimensions();
    if (!proposed || Number.isNaN(proposed.cols) || Number.isNaN(proposed.rows)) {
      return null;
    }
    const cols = Math.max(20, Math.min(400, Math.floor(proposed.cols)));
    const rows = Math.max(5, Math.min(150, Math.floor(proposed.rows)));
    if (this.terminal.cols !== cols || this.terminal.rows !== rows) {
      this.terminal.resize(cols, rows);
    }
    return { cols: this.terminal.cols, rows: this.terminal.rows };
  }

  clear(): void {
    this.terminal.clear();
  }

  focus(): void {
    this.terminal.focus();
  }

  getGridMetrics(container: HTMLElement): TerminalGridMetrics {
    const targetRect = container.getBoundingClientRect();
    const screenEl = container.querySelector('.xterm-screen') as HTMLElement | null;
    const screenRect = screenEl?.getBoundingClientRect() ?? targetRect;
    const cols = Math.max(1, this.terminal.cols);
    const rows = Math.max(1, this.terminal.rows);

    return {
      cols,
      rows,
      targetWidth: targetRect.width,
      targetHeight: targetRect.height,
      screenOffsetX: screenRect.left - targetRect.left,
      screenOffsetY: screenRect.top - targetRect.top,
      screenWidth: screenRect.width,
      screenHeight: screenRect.height,
      cellWidth: screenRect.width / cols,
      cellHeight: screenRect.height / rows,
      deviceScaleFactor: window.devicePixelRatio || 1,
    };
  }

  scrollViewport(direction: 'up' | 'down', lines: number): {
    viewportY: number;
    baseY: number;
    length: number;
    atBottom: boolean;
  } {
    const delta = direction === 'up' ? -Math.max(1, lines) : Math.max(1, lines);
    this.terminal.scrollLines(delta);
    const buf = this.terminal.buffer.active;
    return {
      viewportY: buf.viewportY,
      baseY: buf.baseY,
      length: buf.length,
      atBottom: buf.viewportY >= buf.baseY,
    };
  }

  handleNonTrackingMouse(options: {
    action: string;
    col: number;
    row: number;
    toCol?: number;
    toRow?: number;
  }): {
    selectedText: string;
    lineText: string;
    viewportY: number;
    baseY: number;
  } {
    const buf = this.terminal.buffer.active;
    const cols = Math.max(1, this.terminal.cols);
    const rows = Math.max(1, this.terminal.rows);
    const col = Math.max(1, Math.min(cols, Math.trunc(options.col)));
    const row = Math.max(1, Math.min(rows, Math.trunc(options.row)));
    const absRow = buf.viewportY + (row - 1);
    const lineText = buf.getLine(absRow)?.translateToString(true) ?? '';

    if (options.action === 'double_click') {
      const idx = col - 1;
      if (idx < lineText.length && !/\s/.test(lineText[idx])) {
        let start = idx;
        let end = idx + 1;
        while (start > 0 && !/\s/.test(lineText[start - 1])) start -= 1;
        while (end < lineText.length && !/\s/.test(lineText[end])) end += 1;
        this.terminal.select(start, absRow, end - start);
      } else {
        this.terminal.select(idx, absRow, 1);
      }
    } else if (options.action === 'triple_click') {
      this.terminal.selectLines(absRow, absRow);
    } else if (options.action === 'drag') {
      const endCol = Math.max(1, Math.min(cols, Math.trunc(options.toCol ?? col)));
      const endRow = Math.max(1, Math.min(rows, Math.trunc(options.toRow ?? row)));
      const endAbsRow = buf.viewportY + (endRow - 1);

      const startOffset = absRow * cols + (col - 1);
      const endOffset = endAbsRow * cols + (endCol - 1);
      const minOffset = Math.min(startOffset, endOffset);
      const maxOffset = Math.max(startOffset, endOffset);

      const selRow = Math.floor(minOffset / cols);
      const selCol = minOffset % cols;
      const selLen = Math.max(1, maxOffset - minOffset + 1);
      this.terminal.select(selCol, selRow, selLen);
    } else if (options.action === 'click') {
      this.terminal.clearSelection();
    }

    return {
      selectedText: this.terminal.getSelection(),
      lineText,
      viewportY: buf.viewportY,
      baseY: buf.baseY,
    };
  }

  async waitForIdle(): Promise<void> {
    if (this.pendingWrites > 0) {
      await new Promise<void>((resolve) => {
        this.idleWaiters.push(resolve);
      });
    }
    if (document.fonts?.ready) {
      await document.fonts.ready;
    }
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
  }

  dispose(): void {
    this.webglAddon?.dispose();
    this.webglAddon = null;
    this.terminal.dispose();
  }

  private flushIdleWaiters(): void {
    if (this.pendingWrites === 0 && this.idleWaiters.length > 0) {
      const waiters = this.idleWaiters.splice(0);
      for (const resolve of waiters) resolve();
    }
  }
}
