import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Request, Response, NextFunction } from 'express';
import type { AppConfig } from '../config/index.js';
import { TerminalBridgeError } from './errors.js';

const LOOPBACK_IPS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

/**
 * Checks whether a remote socket/HTTP address originates from loopback.
 */
export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  return LOOPBACK_IPS.has(address);
}

/**
 * Checks whether an Origin header is permitted by the configured allowlist or matches localhost.
 */
export function isAllowedOrigin(origin: string | undefined, config: AppConfig): boolean {
  if (!origin) return true;
  if (config.allowedOrigins.includes(origin)) return true;

  try {
    const url = new URL(origin);
    if (
      (url.hostname === '127.0.0.1' || url.hostname === 'localhost') &&
      (url.protocol === 'http:' || url.protocol === 'https:')
    ) {
      return config.allowedOrigins.some((allowed) => {
        try {
          const allowedUrl = new URL(allowed);
          return allowedUrl.host === url.host && allowedUrl.protocol === url.protocol;
        } catch {
          return false;
        }
      });
    }
  } catch {
    return false;
  }

  return false;
}

/**
 * Extracts a bearer or API-key token from an HTTP request or Socket.IO handshake.
 */
export function extractTokenFromHeaders(
  headers: IncomingMessage['headers'] | Record<string, string | string[] | undefined>,
): string | null {
  const authHeader = headers.authorization;
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    return authHeader.slice(7).trim();
  }
  const apiKey = headers['x-api-key'];
  if (typeof apiKey === 'string' && apiKey.trim()) {
    return apiKey.trim();
  }
  return null;
}

/**
 * Performs constant-time comparison against the configured server authToken.
 */
export function verifyAuthToken(candidate: string | null | undefined, expected: string): boolean {
  if (!candidate || !expected) return false;
  const candidateBuf = Buffer.from(candidate, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (candidateBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(candidateBuf, expectedBuf);
}

/**
 * Validates Host header to defend against DNS rebinding attacks when bound to localhost.
 */
export function isValidLocalHostHeader(hostHeader: string | undefined, config: AppConfig): boolean {
  if (!hostHeader) return false;
  const hostname = hostHeader.split(':')[0]?.toLowerCase();
  if (config.host === '127.0.0.1' || config.host === 'localhost') {
    return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]';
  }
  return true;
}

/**
 * Express middleware enforcing strict authentication on MCP HTTP transport routes.
 */
export function requireTokenAuth(config: AppConfig) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!isValidLocalHostHeader(req.headers.host, config)) {
      res.status(403).json(
        new TerminalBridgeError('FORBIDDEN', 'Invalid Host header.', 403).toJSON(),
      );
      return;
    }

    const token = extractTokenFromHeaders(req.headers);
    if (!verifyAuthToken(token, config.authToken)) {
      res.status(401).json(
        new TerminalBridgeError(
          'UNAUTHORIZED',
          'Missing or invalid Bearer token / x-api-key for protected endpoint.',
          401,
        ).toJSON(),
      );
      return;
    }

    next();
  };
}

/**
 * Express middleware for REST API routes: accepts valid token OR local UI loopback requests
 * when allowUnauthenticatedLocalUi is enabled and Origin passes allowlist checks.
 */
export function requireApiOrLocalUiAuth(config: AppConfig) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!isValidLocalHostHeader(req.headers.host, config)) {
      res.status(403).json(
        new TerminalBridgeError('FORBIDDEN', 'Invalid Host header.', 403).toJSON(),
      );
      return;
    }

    const origin = req.headers.origin;
    if (origin && !isAllowedOrigin(origin, config)) {
      res.status(403).json(
        new TerminalBridgeError('FORBIDDEN', 'Origin not permitted.', 403).toJSON(),
      );
      return;
    }

    const token = extractTokenFromHeaders(req.headers);
    if (verifyAuthToken(token, config.authToken)) {
      next();
      return;
    }

    if (config.allowUnauthenticatedLocalUi && isLoopbackAddress(req.socket.remoteAddress)) {
      next();
      return;
    }

    res.status(401).json(
      new TerminalBridgeError('UNAUTHORIZED', 'Authentication required.', 401).toJSON(),
    );
  };
}
