import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { WebglAddon } from '@xterm/addon-webgl';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import type { ReplayEvent } from './socket.js';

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
    if (!proposed) return null;
    this.fitAddon.fit();
    return { cols: this.terminal.cols, rows: this.terminal.rows };
  }

  clear(): void {
    this.terminal.clear();
  }

  focus(): void {
    this.terminal.focus();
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
