export type ReplayEvent =
  | { type: 'data'; data: string }
  | { type: 'resize'; cols: number; rows: number };

interface BufferedChunk {
  seq: number;
  raw: string;
  clean: string;
  timestamp: string;
  bytes: number;
}

export interface TerminalReadOptions {
  lines?: number;
  since?: number;
  includeAnsi?: boolean;
}

export interface TerminalReadResult {
  text: string;
  timestamp: string;
  seq: number;
  hasMore: boolean;
  truncated: boolean;
  totalBufferedLines: number;
}

const OSC_PATTERN = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const DCS_APC_PM_PATTERN = /\x1b[PX^_][\s\S]*?\x1b\\/g;
const CURSOR_FORWARD_PATTERN = /\x1b\[(\d*)C/g;
const CURSOR_POSITION_PATTERN = /\x1b\[(?:\d+;)?\d*[Hf]/g;
const CSI_PATTERN = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const ESC_TWO_BYTE_PATTERN = /\x1b[@-Z\\-_]/g;

/**
 * Strips ANSI/VT escape codes into readable plain text while preserving spacing and newlines.
 */
export function stripAnsiSequences(input: string): string {
  const withoutOsc = input.replace(OSC_PATTERN, '').replace(DCS_APC_PM_PATTERN, '');

  const withSpacing = withoutOsc
    .replace(CURSOR_FORWARD_PATTERN, (_m, n: string) => {
      const count = Math.min(Number.parseInt(n || '1', 10) || 1, 32);
      return ' '.repeat(count);
    })
    .replace(CURSOR_POSITION_PATTERN, '\n')
    .replace(CSI_PATTERN, '')
    .replace(ESC_TWO_BYTE_PATTERN, '');

  const normalizedNewlines = withSpacing.replace(/\r\n/g, '\n');

  // Resolve bare carriage returns (\r without \n) line by line so progress spinners don't pile up.
  const lines = normalizedNewlines.split('\n').map((line) => {
    if (!line.includes('\r')) return line;
    const segments = line.split('\r');
    return segments[segments.length - 1] ?? '';
  });

  return lines.join('\n');
}

/**
 * Bounded ring buffer storing both sequence-indexed output chunks for MCP reads
 * and raw VT + resize replay logs for browser / Playwright xterm.js reconnection.
 */
export class TerminalBuffer {
  private readonly maxBytes: number;
  private readonly maxLines: number;

  private chunks: BufferedChunk[] = [];
  private chunkBytes = 0;
  private currentSeq = 0;
  private truncatedChunks = false;

  private replayEvents: ReplayEvent[] = [];
  private replayBytes = 0;

  constructor(options: { maxBytes: number; maxLines: number }) {
    this.maxBytes = Math.max(4096, options.maxBytes);
    this.maxLines = Math.max(50, options.maxLines);
  }

  get seq(): number {
    return this.currentSeq;
  }

  /**
   * Appends raw PTY output data and updates bounded chunk + replay stores.
   */
  appendData(rawData: string, timestamp = new Date().toISOString()): number {
    if (!rawData) return this.currentSeq;

    this.currentSeq += 1;
    const bytes = Buffer.byteLength(rawData, 'utf8');
    const clean = stripAnsiSequences(rawData);

    this.chunks.push({
      seq: this.currentSeq,
      raw: rawData,
      clean,
      timestamp,
      bytes,
    });
    this.chunkBytes += bytes;
    this.trimChunks();

    const lastReplay = this.replayEvents[this.replayEvents.length - 1];
    if (lastReplay && lastReplay.type === 'data' && lastReplay.data.length < 16384) {
      lastReplay.data += rawData;
    } else {
      this.replayEvents.push({ type: 'data', data: rawData });
    }
    this.replayBytes += bytes;
    this.trimReplay();

    return this.currentSeq;
  }

  /**
   * Records a terminal resize event in the ordered replay log so reconnecting renderers match wraps.
   */
  appendResize(cols: number, rows: number): void {
    const last = this.replayEvents[this.replayEvents.length - 1];
    if (last && last.type === 'resize') {
      last.cols = cols;
      last.rows = rows;
      return;
    }
    this.replayEvents.push({ type: 'resize', cols, rows });
    this.trimReplay();
  }

  /**
   * Clears buffered terminal history when terminal_clear is invoked.
   */
  clear(): void {
    this.chunks = [];
    this.chunkBytes = 0;
    this.replayEvents = [];
    this.replayBytes = 0;
    this.truncatedChunks = false;
  }

  /**
   * Reads terminal output filtered by sequence cursor (`since`) and/or trailing line count (`lines`).
   */
  read(options: TerminalReadOptions = {}): TerminalReadResult {
    const includeAnsi = options.includeAnsi ?? false;
    const since = options.since;
    const timestamp =
      this.chunks[this.chunks.length - 1]?.timestamp ?? new Date().toISOString();

    let selected = this.chunks;
    let truncated = false;

    if (since !== undefined) {
      const oldestSeq = this.chunks[0]?.seq ?? this.currentSeq + 1;
      if (this.truncatedChunks && since < oldestSeq - 1) {
        truncated = true;
      }
      selected = this.chunks.filter((chunk) => chunk.seq > since);
    }

    const joined = selected
      .map((chunk) => (includeAnsi ? chunk.raw : chunk.clean))
      .join('');

    const allLines = joined.length === 0 ? [] : joined.split('\n');
    const totalBufferedLines = allLines.length;

    let text = joined;
    let hasMore = truncated;

    if (options.lines !== undefined && options.lines > 0 && allLines.length > options.lines) {
      const tail = allLines.slice(-options.lines);
      text = tail.join('\n');
      hasMore = true;
    }

    return {
      text,
      timestamp,
      seq: this.currentSeq,
      hasMore,
      truncated,
      totalBufferedLines,
    };
  }

  /**
   * Returns a defensive snapshot of replay events for attaching a browser/Playwright renderer.
   */
  getReplayEvents(): ReplayEvent[] {
    return this.replayEvents.map((event) => ({ ...event }));
  }

  private trimChunks(): void {
    while (this.chunkBytes > this.maxBytes && this.chunks.length > 1) {
      const removed = this.chunks.shift();
      if (removed) {
        this.chunkBytes -= removed.bytes;
        this.truncatedChunks = true;
      }
    }

    // Approximate line bound enforcement by trimming oldest chunks if buffered lines exceed maxLines.
    let lineCount = 0;
    for (let i = this.chunks.length - 1; i >= 0; i -= 1) {
      const chunk = this.chunks[i];
      lineCount += chunk.clean.split('\n').length - 1;
      if (lineCount > this.maxLines && i > 0) {
        const dropped = this.chunks.splice(0, i);
        for (const item of dropped) {
          this.chunkBytes -= item.bytes;
        }
        this.truncatedChunks = true;
        break;
      }
    }
  }

  private trimReplay(): void {
    while (this.replayBytes > this.maxBytes && this.replayEvents.length > 1) {
      const removed = this.replayEvents.shift();
      if (removed && removed.type === 'data') {
        this.replayBytes -= Buffer.byteLength(removed.data, 'utf8');
      }
    }
  }
}
