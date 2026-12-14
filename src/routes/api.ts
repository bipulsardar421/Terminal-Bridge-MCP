import { Router } from 'express';
import { z } from 'zod';
import {
  SettingsUpdateSchema,
  ShellTypeSchema,
  getPublicSettings,
  type AppConfig,
} from '../config/index.js';
import type { ScreenshotManager } from '../screenshot/screenshot-manager.js';
import { KeyModifierSchema, TerminalKeySchema } from '../terminal/key-mapper.js';
import { dispatchTerminalMouse } from '../terminal/mouse-controller.js';
import {
  MouseActionSchema,
  MouseButtonSchema,
  MouseModifierSchema,
  MouseScrollDirectionSchema,
} from '../terminal/mouse-mapper.js';
import { probeAvailableShells } from '../terminal/shell-resolver.js';
import type { TerminalManager } from '../terminal/terminal-manager.js';
import { TerminalBridgeError, normalizeError } from '../utils/errors.js';

const CreateSessionBodySchema = z.object({
  shell: ShellTypeSchema.optional(),
  cwd: z.string().min(1).optional(),
  cols: z.number().int().min(20).max(400).optional(),
  rows: z.number().int().min(5).max(150).optional(),
  env: z.record(z.string(), z.string()).optional(),
  idempotencyKey: z.string().min(1).max(128).optional(),
});

const WriteBodySchema = z.object({
  text: z.string(),
  appendNewline: z.boolean().optional().default(false),
});

const SendKeyBodySchema = z.object({
  key: TerminalKeySchema.optional(),
  modifiers: z.array(KeyModifierSchema).optional(),
  rawSequence: z.string().optional(),
  repeat: z.number().int().min(1).max(100).optional(),
  respectApplicationCursor: z.boolean().optional(),
});

const KeyboardSequenceStepSchema = z.object({
  type: z.enum(['key', 'shortcut', 'text', 'wait']),
  key: z.string().min(1).optional(),
  modifiers: z.array(KeyModifierSchema).optional(),
  shortcut: z.string().min(1).optional(),
  text: z.string().optional(),
  rawSequence: z.string().min(1).optional(),
  repeat: z.number().int().min(1).max(100).optional(),
  delayMs: z.number().int().min(0).max(1000).optional(),
  ms: z.number().int().min(0).max(5000).optional(),
  pressEnter: z.boolean().optional(),
});

const KeyboardBodySchema = z.object({
  action: z.enum(['press', 'type', 'shortcut', 'sequence']),
  key: z.string().min(1).optional(),
  modifiers: z.array(KeyModifierSchema).optional(),
  shortcut: z.string().min(1).optional(),
  text: z.string().optional(),
  rawSequence: z.string().min(1).optional(),
  repeat: z.number().int().min(1).max(100).optional(),
  delayMs: z.number().int().min(0).max(1000).optional(),
  pressEnter: z.boolean().optional(),
  bracketedPaste: z.boolean().optional(),
  respectApplicationCursor: z.boolean().optional(),
  steps: z.array(KeyboardSequenceStepSchema).min(1).max(50).optional(),
});

const MouseBodySchema = z.object({
  action: MouseActionSchema,
  col: z.number().int().min(1).max(400).optional(),
  row: z.number().int().min(1).max(150).optional(),
  x: z.number().min(0).max(4000).optional(),
  y: z.number().min(0).max(4000).optional(),
  toCol: z.number().int().min(1).max(400).optional(),
  toRow: z.number().int().min(1).max(150).optional(),
  toX: z.number().min(0).max(4000).optional(),
  toY: z.number().min(0).max(4000).optional(),
  button: MouseButtonSchema.optional(),
  modifiers: z.array(MouseModifierSchema).optional(),
  scrollDirection: MouseScrollDirectionSchema.optional(),
  scrollAmount: z.number().int().min(1).max(50).optional(),
  forcePtyMouse: z.boolean().optional(),
});

const ResizeBodySchema = z.object({
  cols: z.number().int().min(20).max(400),
  rows: z.number().int().min(5).max(150),
});

const ReadQuerySchema = z.object({
  lines: z.coerce.number().int().min(1).max(5000).optional(),
  since: z.coerce.number().int().min(0).optional(),
  includeAnsi: z.coerce.boolean().optional(),
});

const ScreenshotBodySchema = z.object({
  fullPage: z.boolean().optional().default(false),
  includeTimestamp: z.boolean().optional().default(true),
  width: z.number().int().min(320).max(3840).optional(),
  height: z.number().int().min(200).max(2160).optional(),
});

const ApprovalBodySchema = z.object({
  approve: z.boolean(),
});

export interface ApiDependencies {
  config: AppConfig;
  terminalManager: TerminalManager;
  screenshotManager: ScreenshotManager;
  getMcpConnectionCount: () => number;
}

function sendApiError(res: { status: (code: number) => { json: (body: unknown) => void } }, err: unknown): void {
  const normalized = normalizeError(
    err instanceof z.ZodError
      ? new TerminalBridgeError('INVALID_INPUT', err.issues.map((i) => i.message).join('; '), 400)
      : err,
  );
  res.status(normalized.statusCode).json(normalized.toJSON());
}

/**
 * Creates REST API routes shared by the web dashboard and local STDIO bridge.
 */
export function createApiRouter(deps: ApiDependencies): Router {
  const router = Router();

  router.get('/api/meta', (_req, res) => {
    res.json({
      shells: probeAvailableShells(deps.config),
      settings: getPublicSettings(deps.config),
      screenshotEngine: deps.screenshotManager.getStatus(),
      mcpConnections: deps.getMcpConnectionCount(),
    });
  });

  router.get('/api/settings', (_req, res) => {
    res.json({ settings: getPublicSettings(deps.config) });
  });

  router.put('/api/settings', (req, res) => {
    try {
      const updates = SettingsUpdateSchema.parse(req.body);
      if (updates.defaultShell !== undefined) deps.config.defaultShell = updates.defaultShell;
      if (updates.defaultCwd !== undefined) deps.config.defaultCwd = updates.defaultCwd;
      if (updates.defaultCols !== undefined) deps.config.defaultCols = updates.defaultCols;
      if (updates.defaultRows !== undefined) deps.config.defaultRows = updates.defaultRows;
      if (updates.maxSessions !== undefined) deps.config.maxSessions = updates.maxSessions;
      if (updates.requirePrivilegedApproval !== undefined) {
        deps.config.requirePrivilegedApproval = updates.requirePrivilegedApproval;
      }
      if (updates.allowedCwdRoots !== undefined) {
        deps.config.allowedCwdRoots = updates.allowedCwdRoots;
      }
      if (updates.allowedShells !== undefined) {
        deps.config.allowedShells = updates.allowedShells;
      }
      if (updates.screenshot) {
        if (updates.screenshot.width !== undefined) {
          deps.config.screenshot.width = updates.screenshot.width;
        }
        if (updates.screenshot.height !== undefined) {
          deps.config.screenshot.height = updates.screenshot.height;
        }
        if (updates.screenshot.deviceScaleFactor !== undefined) {
          deps.config.screenshot.deviceScaleFactor = updates.screenshot.deviceScaleFactor;
        }
        if (updates.screenshot.settleMs !== undefined) {
          deps.config.screenshot.settleMs = updates.screenshot.settleMs;
        }
      }
      res.json({ ok: true, settings: getPublicSettings(deps.config) });
    } catch (err) {
      sendApiError(res, err);
    }
  });

  router.get('/api/sessions', (_req, res) => {
    res.json({ sessions: deps.terminalManager.listSessions() });
  });

  router.post('/api/sessions', (req, res) => {
    try {
      const parsed = CreateSessionBodySchema.parse(req.body ?? {});
      const session = deps.terminalManager.createSession(parsed);
      res.status(201).json({ session: session.getSummary() });
    } catch (err) {
      sendApiError(res, err);
    }
  });

  router.get('/api/sessions/:sessionId', (req, res) => {
    try {
      const session = deps.terminalManager.getSession(req.params.sessionId);
      res.json({
        session: session.getSummary(),
        pendingApprovals: session.getPendingApprovals(),
      });
    } catch (err) {
      const normalized = normalizeError(err);
      res.status(normalized.statusCode).json(normalized.toJSON());
    }
  });

  router.post('/api/sessions/:sessionId/write', (req, res) => {
    try {
      const parsed = WriteBodySchema.parse(req.body ?? {});
      const session = deps.terminalManager.getSession(req.params.sessionId);
      const result = session.write(parsed.text, { appendNewline: parsed.appendNewline });
      res.json({ ok: true, ...result });
    } catch (err) {
      const normalized = normalizeError(err);
      res.status(normalized.statusCode).json(normalized.toJSON());
    }
  });

  router.post('/api/sessions/:sessionId/key', (req, res) => {
    try {
      const parsed = SendKeyBodySchema.parse(req.body ?? {});
      const session = deps.terminalManager.getSession(req.params.sessionId);
      const result = session.sendKey(parsed);
      res.json({ ok: true, ...result });
    } catch (err) {
      const normalized = normalizeError(err);
      res.status(normalized.statusCode).json(normalized.toJSON());
    }
  });

  router.post('/api/sessions/:sessionId/keyboard', async (req, res) => {
    try {
      const parsed = KeyboardBodySchema.parse(req.body ?? {});
      const session = deps.terminalManager.getSession(req.params.sessionId);
      const result = await session.sendKeyboard(parsed);
      res.json({ ok: true, ...result });
    } catch (err) {
      sendApiError(res, err);
    }
  });

  router.post('/api/sessions/:sessionId/mouse', async (req, res) => {
    try {
      const parsed = MouseBodySchema.parse(req.body ?? {});
      const result = await dispatchTerminalMouse(
        deps.terminalManager,
        deps.screenshotManager,
        req.params.sessionId,
        parsed,
      );
      res.json({ ok: true, ...result });
    } catch (err) {
      sendApiError(res, err);
    }
  });

  router.get('/api/sessions/:sessionId/read', (req, res) => {
    try {
      const parsed = ReadQuerySchema.parse(req.query);
      const session = deps.terminalManager.getSession(req.params.sessionId);
      const output = session.read(parsed);
      res.json(output);
    } catch (err) {
      const normalized = normalizeError(err);
      res.status(normalized.statusCode).json(normalized.toJSON());
    }
  });

  router.post('/api/sessions/:sessionId/resize', (req, res) => {
    try {
      const parsed = ResizeBodySchema.parse(req.body ?? {});
      const session = deps.terminalManager.getSession(req.params.sessionId);
      const dims = session.resize(parsed.cols, parsed.rows);
      res.json({ ok: true, ...dims });
    } catch (err) {
      const normalized = normalizeError(err);
      res.status(normalized.statusCode).json(normalized.toJSON());
    }
  });

  router.post('/api/sessions/:sessionId/clear', (req, res) => {
    try {
      const session = deps.terminalManager.getSession(req.params.sessionId);
      const result = session.clear();
      res.json(result);
    } catch (err) {
      const normalized = normalizeError(err);
      res.status(normalized.statusCode).json(normalized.toJSON());
    }
  });

  router.post('/api/sessions/:sessionId/screenshot', async (req, res) => {
    try {
      const parsed = ScreenshotBodySchema.parse(req.body ?? {});
      const capture = await deps.screenshotManager.captureScreenshot(req.params.sessionId, parsed);
      res.json({
        sessionId: capture.sessionId,
        mimeType: capture.mimeType,
        base64: capture.base64,
        dataUrl: `data:image/png;base64,${capture.base64}`,
        width: capture.width,
        height: capture.height,
        cols: capture.cols,
        rows: capture.rows,
        grid: capture.grid,
        timestamp: capture.timestamp,
        filePath: capture.filePath,
      });
    } catch (err) {
      const normalized = normalizeError(err);
      res.status(normalized.statusCode).json(normalized.toJSON());
    }
  });

  router.post('/api/sessions/:sessionId/approvals/:approvalId', (req, res) => {
    try {
      const parsed = ApprovalBodySchema.parse(req.body ?? {});
      const session = deps.terminalManager.getSession(req.params.sessionId);
      const approval = parsed.approve
        ? session.approvePendingInput(req.params.approvalId)
        : session.rejectPendingInput(req.params.approvalId);
      res.json({ ok: true, approved: parsed.approve, approval });
    } catch (err) {
      const normalized = normalizeError(err);
      res.status(normalized.statusCode).json(normalized.toJSON());
    }
  });

  router.delete('/api/sessions/:sessionId', (req, res) => {
    try {
      const closed = deps.terminalManager.closeSession(req.params.sessionId);
      res.json({ ok: true, session: closed });
    } catch (err) {
      const normalized = normalizeError(err);
      res.status(normalized.statusCode).json(normalized.toJSON());
    }
  });

  return router;
}
