import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import type { AppConfig } from '../config/index.js';
import type { TerminalManager } from '../terminal/terminal-manager.js';
import { TerminalBridgeError } from '../utils/errors.js';
import { getLogger } from '../utils/logger.js';

export interface CaptureScreenshotOptions {
  fullPage?: boolean;
  includeTimestamp?: boolean;
  width?: number;
  height?: number;
  saveToFile?: boolean;
}

export interface ScreenshotCaptureResult {
  sessionId: string;
  buffer: Buffer;
  base64: string;
  mimeType: 'image/png';
  width: number;
  height: number;
  timestamp: string;
  filePath?: string;
}

interface SessionRendererPage {
  sessionId: string;
  page: Page;
  connected: boolean;
}

function readPngDimensions(buffer: Buffer): { width: number; height: number } {
  // PNG signature is 8 bytes, followed by IHDR chunk length (4), 'IHDR' (4), width (4 BE), height (4 BE).
  if (buffer.length >= 24 && buffer.subarray(12, 16).toString('ascii') === 'IHDR') {
    return {
      width: buffer.readUInt32BE(16),
      height: buffer.readUInt32BE(20),
    };
  }
  return { width: 0, height: 0 };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Manages headless Playwright browser/pages attached to live xterm.js terminal renderers
 * for high-fidelity PNG screenshot capture.
 */
export class ScreenshotManager extends EventEmitter {
  private readonly config: AppConfig;
  private readonly terminalManager: TerminalManager;
  private readonly logger = getLogger();
  private readonly pages = new Map<string, SessionRendererPage>();

  private serverBaseUrl: string | null = null;
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private launchingPromise: Promise<Browser> | null = null;
  private activeChannel: string | null = null;
  private lastError: string | null = null;

  constructor(config: AppConfig, terminalManager: TerminalManager) {
    super();
    this.config = config;
    this.terminalManager = terminalManager;

    this.terminalManager.on('session:closed', ({ sessionId }: { sessionId: string }) => {
      void this.closeSessionPage(sessionId);
    });
  }

  /**
   * Configures the live Express URL where the xterm.js frontend is served.
   */
  setServerBaseUrl(url: string): void {
    this.serverBaseUrl = url.replace(/\/$/, '');
  }

  /**
   * Returns current Playwright browser/renderer status without leaking sensitive details.
   */
  getStatus(): {
    browserConnected: boolean;
    activeChannel: string | null;
    attachedSessions: string[];
    autoLaunch: boolean;
    lastError: string | null;
  } {
    return {
      browserConnected: Boolean(this.browser?.isConnected()),
      activeChannel: this.activeChannel,
      attachedSessions: Array.from(this.pages.entries())
        .filter(([, entry]) => entry.connected && !entry.page.isClosed())
        .map(([sessionId]) => sessionId),
      autoLaunch: this.config.screenshot.autoLaunch,
      lastError: this.lastError,
    };
  }

  /**
   * Explicitly connects or attaches a Playwright xterm.js renderer page to a terminal session.
   */
  async connectRenderer(sessionId: string): Promise<void> {
    this.terminalManager.getSession(sessionId);
    await this.ensureSessionPage(sessionId);
  }

  /**
   * Disconnects the Playwright renderer page for one session or all sessions.
   */
  async disconnectRenderer(sessionId?: string): Promise<void> {
    if (sessionId) {
      await this.closeSessionPage(sessionId);
      return;
    }
    await this.shutdown();
  }

  /**
   * Captures a PNG screenshot of the rendered xterm.js terminal for the specified session.
   */
  async captureScreenshot(
    sessionId: string,
    options: CaptureScreenshotOptions = {},
  ): Promise<ScreenshotCaptureResult> {
    const session = this.terminalManager.getSession(sessionId);
    if (session.status === 'closed') {
      throw new TerminalBridgeError(
        'SESSION_CLOSED',
        `Session "${sessionId}" is closed and cannot be screenshotted.`,
        410,
      );
    }

    if (!this.serverBaseUrl) {
      throw new TerminalBridgeError(
        'RENDERER_NOT_CONNECTED',
        'Web terminal server URL is not initialized; no browser renderer can connect.',
        503,
      );
    }

    const existing = this.pages.get(sessionId);
    const hasConnectedPage = Boolean(existing && existing.connected && !existing.page.isClosed());

    if (!hasConnectedPage && !this.config.screenshot.autoLaunch) {
      throw new TerminalBridgeError(
        'RENDERER_NOT_CONNECTED',
        `No browser renderer is connected for session "${sessionId}". Attach a renderer or enable SCREENSHOT_AUTO_LAUNCH.`,
        503,
        { sessionId },
      );
    }

    // Wait briefly if PTY output is actively streaming so fast TUI frames finish drawing.
    await this.waitForPtySettle(sessionId);

    const entry = await this.ensureSessionPage(sessionId, {
      width: options.width,
      height: options.height,
    });

    const targetSeq = session.read().seq;
    const summary = session.getSummary();

    try {
      // Ensure renderer dimensions and output sequence match the live PTY session before capture.
      await entry.page.evaluate(
        async ({ cols, rows, expectedSeq }) => {
          const bridge = (
            window as unknown as {
              __TERMINAL_BRIDGE_RENDERER__?: {
                ready: boolean;
                syncAndWait: (opts: {
                  cols: number;
                  rows: number;
                  expectedSeq: number;
                  timeoutMs: number;
                }) => Promise<void>;
              };
            }
          ).__TERMINAL_BRIDGE_RENDERER__;
          if (!bridge || !bridge.ready) {
            throw new Error('xterm.js renderer bridge is not ready.');
          }
          await bridge.syncAndWait({
            cols,
            rows,
            expectedSeq,
            timeoutMs: 3000,
          });
        },
        { cols: summary.cols, rows: summary.rows, expectedSeq: targetSeq },
      );

      // Expand viewport if the rendered terminal exceeds the configured viewport dimensions.
      const containerLocator = entry.page.locator('#terminal-capture-target');
      await containerLocator.waitFor({ state: 'visible', timeout: 5000 });
      const box = await containerLocator.boundingBox();
      const targetWidth = options.width ?? this.config.screenshot.width;
      const targetHeight = options.height ?? this.config.screenshot.height;
      if (box) {
        const neededW = Math.max(targetWidth, Math.ceil(box.width + 24));
        const neededH = Math.max(targetHeight, Math.ceil(box.height + 24));
        const currentVp = entry.page.viewportSize();
        if (!currentVp || currentVp.width < neededW || currentVp.height < neededH) {
          await entry.page.setViewportSize({ width: neededW, height: neededH });
          await delay(30);
        }
      }

      const buffer = options.fullPage
        ? await entry.page.screenshot({
            type: 'png',
            fullPage: true,
            animations: 'disabled',
            caret: 'initial',
          })
        : await containerLocator.screenshot({
            type: 'png',
            animations: 'disabled',
            caret: 'initial',
          });

      const { width, height } = readPngDimensions(buffer);
      const timestamp = new Date().toISOString();
      const base64 = buffer.toString('base64');

      let filePath: string | undefined;
      if (options.saveToFile !== false) {
        filePath = await this.saveScreenshotFile(sessionId, buffer);
      }

      this.lastError = null;
      this.emit('screenshot:captured', {
        sessionId,
        capturedAt: timestamp,
        dataUrl: `data:image/png;base64,${base64}`,
        width,
        height,
      });

      return {
        sessionId,
        buffer,
        base64,
        mimeType: 'image/png',
        width,
        height,
        timestamp,
        filePath,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.lastError = message;
      this.logger.error({ sessionId, err: message }, 'Failed to capture terminal screenshot');

      // If the Playwright page crashed or closed mid-capture, tear it down cleanly.
      if (entry.page.isClosed() || !this.browser?.isConnected()) {
        await this.closeSessionPage(sessionId);
        throw new TerminalBridgeError(
          'RENDERER_NOT_CONNECTED',
          `Browser renderer disconnected during screenshot capture: ${message}`,
          503,
          { sessionId },
        );
      }

      throw new TerminalBridgeError(
        'SCREENSHOT_FAILED',
        `Failed to capture terminal screenshot: ${message}`,
        500,
        { sessionId },
      );
    }
  }

  /**
   * Closes all Playwright pages and shuts down the browser instance cleanly.
   */
  async shutdown(): Promise<void> {
    for (const sessionId of Array.from(this.pages.keys())) {
      await this.closeSessionPage(sessionId);
    }

    if (this.context) {
      try {
        await this.context.close();
      } catch {
        // Ignore close errors during shutdown.
      }
      this.context = null;
    }

    if (this.browser) {
      try {
        await this.browser.close();
      } catch {
        // Ignore close errors during shutdown.
      }
      this.browser = null;
    }

    this.activeChannel = null;
  }

  private async waitForPtySettle(sessionId: string): Promise<void> {
    const settleMs = this.config.screenshot.settleMs;
    if (settleMs <= 0) return;

    const deadline = Date.now() + Math.min(settleMs * 4, 600);
    while (Date.now() < deadline) {
      const session = this.terminalManager.getSession(sessionId);
      const elapsed = Date.now() - session.lastDataAt;
      if (elapsed >= Math.min(settleMs, 100)) {
        break;
      }
      await delay(25);
    }
  }

  private async ensureBrowser(): Promise<{ browser: Browser; context: BrowserContext }> {
    if (this.browser?.isConnected() && this.context) {
      return { browser: this.browser, context: this.context };
    }

    if (this.launchingPromise) {
      const browser = await this.launchingPromise;
      if (!this.context) {
        this.context = await this.createContext(browser);
      }
      return { browser, context: this.context };
    }

    this.launchingPromise = this.launchBrowserWithFallback();
    try {
      const browser = await this.launchingPromise;
      this.browser = browser;
      this.context = await this.createContext(browser);
      return { browser, context: this.context };
    } finally {
      this.launchingPromise = null;
    }
  }

  private async createContext(browser: Browser): Promise<BrowserContext> {
    const context = await browser.newContext({
      viewport: {
        width: this.config.screenshot.width,
        height: this.config.screenshot.height,
      },
      deviceScaleFactor: this.config.screenshot.deviceScaleFactor,
      colorScheme: 'dark',
    });

    // Pass auth token securely via init script so secrets never appear in URLs.
    const token = this.config.authToken;
    await context.addInitScript((injectedToken: string) => {
      (window as unknown as { __TB_AUTH_TOKEN__?: string }).__TB_AUTH_TOKEN__ = injectedToken;
    }, token);

    return context;
  }

  private async launchBrowserWithFallback(): Promise<Browser> {
    const candidates: Array<string | undefined> = [];
    if (this.config.screenshot.channel) {
      candidates.push(this.config.screenshot.channel);
    } else {
      const defaultExecutable = chromium.executablePath();
      if (defaultExecutable && fs.existsSync(defaultExecutable)) {
        candidates.push(undefined);
      }
      candidates.push('msedge', 'chrome');
    }

    const errors: string[] = [];
    for (const channel of candidates) {
      try {
        const browser = await chromium.launch({
          headless: this.config.screenshot.headless,
          ...(channel ? { channel } : {}),
          args: [
            '--disable-gpu-sandbox',
            '--no-first-run',
            '--no-default-browser-check',
          ],
        });

        this.activeChannel = channel ?? 'chromium';
        this.lastError = null;

        browser.on('disconnected', () => {
          this.logger.warn('Playwright browser disconnected');
          for (const [sid] of this.pages.entries()) {
            try {
              this.terminalManager.getSession(sid).setPlaywrightConnected(false);
            } catch {
              // Ignore exited/closed session.
            }
          }
          this.pages.clear();
          this.context = null;
          this.browser = null;
          this.activeChannel = null;
        });

        this.logger.info(
          { channel: this.activeChannel, version: browser.version() },
          'Playwright browser launched for terminal screenshots',
        );
        return browser;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        errors.push(`${channel ?? 'chromium'}: ${message}`);
      }
    }

    const failure = `Unable to launch Playwright browser (${errors.join(' | ')})`;
    this.lastError = failure;
    throw new TerminalBridgeError('RENDERER_NOT_CONNECTED', failure, 503);
  }

  private async ensureSessionPage(
    sessionId: string,
    viewportOverride?: { width?: number; height?: number },
  ): Promise<SessionRendererPage> {
    const existing = this.pages.get(sessionId);
    if (existing && existing.connected && !existing.page.isClosed()) {
      if (viewportOverride?.width || viewportOverride?.height) {
        await existing.page.setViewportSize({
          width: viewportOverride.width ?? this.config.screenshot.width,
          height: viewportOverride.height ?? this.config.screenshot.height,
        });
      }
      return existing;
    }

    const { context } = await this.ensureBrowser();
    const page = await context.newPage();

    if (viewportOverride?.width || viewportOverride?.height) {
      await page.setViewportSize({
        width: viewportOverride.width ?? this.config.screenshot.width,
        height: viewportOverride.height ?? this.config.screenshot.height,
      });
    }

    const entry: SessionRendererPage = {
      sessionId,
      page,
      connected: false,
    };
    this.pages.set(sessionId, entry);

    const markDisconnected = () => {
      entry.connected = false;
      this.pages.delete(sessionId);
      try {
        this.terminalManager.getSession(sessionId).setPlaywrightConnected(false);
      } catch {
        // Session may already be gone.
      }
    };

    page.on('close', markDisconnected);
    page.on('crash', () => {
      this.logger.warn({ sessionId }, 'Playwright renderer page crashed');
      markDisconnected();
    });

    try {
      const targetUrl = `${this.serverBaseUrl}/?renderer=1&sessionId=${encodeURIComponent(sessionId)}`;
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 15_000 });
      await page.waitForFunction(
        () =>
          Boolean(
            (window as unknown as { __TERMINAL_BRIDGE_RENDERER__?: { ready?: boolean } })
              .__TERMINAL_BRIDGE_RENDERER__?.ready,
          ),
        undefined,
        { timeout: 10_000 },
      );

      entry.connected = true;
      this.terminalManager.getSession(sessionId).setPlaywrightConnected(true);
      return entry;
    } catch (err) {
      await this.closeSessionPage(sessionId);
      const message = err instanceof Error ? err.message : String(err);
      throw new TerminalBridgeError(
        'RENDERER_NOT_CONNECTED',
        `Failed to connect browser renderer to session "${sessionId}": ${message}`,
        503,
      );
    }
  }

  private async closeSessionPage(sessionId: string): Promise<void> {
    const entry = this.pages.get(sessionId);
    if (!entry) return;
    this.pages.delete(sessionId);
    entry.connected = false;

    try {
      this.terminalManager.getSession(sessionId).setPlaywrightConnected(false);
    } catch {
      // Session already removed.
    }

    if (!entry.page.isClosed()) {
      try {
        await entry.page.close();
      } catch {
        // Ignore close errors.
      }
    }
  }

  private async saveScreenshotFile(sessionId: string, buffer: Buffer): Promise<string | undefined> {
    try {
      await fs.promises.mkdir(this.config.screenshot.outputDir, { recursive: true });
      const safeId = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_');
      const filePath = path.join(this.config.screenshot.outputDir, `latest-${safeId}.png`);
      await fs.promises.writeFile(filePath, buffer);
      return filePath;
    } catch (err) {
      this.logger.warn(
        { sessionId, err: err instanceof Error ? err.message : String(err) },
        'Unable to write screenshot file to disk',
      );
      return undefined;
    }
  }
}
