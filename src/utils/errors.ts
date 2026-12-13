export type ErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_SESSION_ID'
  | 'SESSION_NOT_FOUND'
  | 'SESSION_LIMIT_REACHED'
  | 'SESSION_EXITED'
  | 'SESSION_CLOSED'
  | 'SHELL_NOT_ALLOWED'
  | 'SHELL_NOT_AVAILABLE'
  | 'CWD_NOT_ALLOWED'
  | 'CWD_NOT_FOUND'
  | 'PRIVILEGED_APPROVAL_REQUIRED'
  | 'RENDERER_NOT_CONNECTED'
  | 'SCREENSHOT_FAILED'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'INTERNAL_ERROR';

/**
 * Structured domain error used across terminal, HTTP, Socket.IO, and MCP layers.
 */
export class TerminalBridgeError extends Error {
  readonly code: ErrorCode;
  readonly statusCode: number;
  readonly details?: Record<string, unknown>;

  constructor(
    code: ErrorCode,
    message: string,
    statusCode = 400,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'TerminalBridgeError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }

  toJSON(): { error: { code: ErrorCode; message: string; details?: Record<string, unknown> } } {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.details ? { details: this.details } : {}),
      },
    };
  }
}

/**
 * Normalizes unknown thrown values into a TerminalBridgeError.
 */
export function normalizeError(err: unknown): TerminalBridgeError {
  if (err instanceof TerminalBridgeError) {
    return err;
  }
  if (err instanceof Error) {
    return new TerminalBridgeError('INTERNAL_ERROR', err.message, 500);
  }
  return new TerminalBridgeError('INTERNAL_ERROR', String(err), 500);
}

/**
 * Formats an error as a structured MCP tool error response.
 */
export function toMcpErrorResult(err: unknown): {
  isError: true;
  content: Array<{ type: 'text'; text: string }>;
} {
  const normalized = normalizeError(err);
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify(normalized.toJSON(), null, 2),
      },
    ],
  };
}
