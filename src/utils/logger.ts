import fs from 'node:fs';
import path from 'node:path';
import pino, { type Logger, type StreamEntry } from 'pino';

export interface LoggerOptions {
  level?: string;
  logFile?: string;
  silent?: boolean;
}

let rootLogger: Logger | null = null;

/**
 * Creates a Pino logger that writes strictly to stderr and an optional log file.
 * Never writes to stdout so STDIO MCP protocol framing remains uncorrupted.
 */
export function createLogger(options: LoggerOptions = {}): Logger {
  const level = options.silent ? 'silent' : options.level ?? process.env.LOG_LEVEL ?? 'info';
  const streams: StreamEntry[] = [
    {
      level: level as pino.Level,
      stream: process.stderr,
    },
  ];

  const logFile = options.logFile ?? process.env.LOG_FILE;
  if (logFile && !options.silent) {
    try {
      const resolved = path.resolve(logFile);
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
      streams.push({
        level: level as pino.Level,
        stream: pino.destination({ dest: resolved, append: true, sync: false }),
      });
    } catch {
      // Fall back to stderr-only if log file path cannot be opened.
    }
  }

  return pino(
    {
      name: 'terminalbridge-mcp',
      level,
      redact: {
        paths: [
          'authToken',
          'token',
          'password',
          'secret',
          'env',
          '*.authToken',
          '*.token',
          '*.password',
          '*.secret',
          'headers.authorization',
          'headers["x-api-key"]',
        ],
        censor: '[REDACTED]',
      },
      timestamp: pino.stdTimeFunctions.isoTime,
    },
    pino.multistream(streams),
  );
}

/**
 * Initializes or returns the shared application logger.
 */
export function getLogger(options?: LoggerOptions): Logger {
  if (!rootLogger || options) {
    rootLogger = createLogger(options);
  }
  return rootLogger;
}
