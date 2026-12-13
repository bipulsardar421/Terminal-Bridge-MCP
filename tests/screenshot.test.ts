import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { io as ioClient, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTerminalBridgeApp, type TerminalBridgeApp } from '../src/app.js';
import { loadConfig, PROJECT_ROOT } from '../src/config/index.js';
import { LocalTerminalBridgeBackend } from '../src/mcp/backend.js';
import { mountStreamableHttpMcp } from '../src/mcp/http-transport.js';

function assertValidPng(buffer: Buffer) {
  expect(buffer.length).toBeGreaterThan(200);
  // PNG magic header: 89 50 4E 47 0D 0A 1A 0A
  expect(buffer.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  expect(width).toBeGreaterThan(100);
  expect(height).toBeGreaterThan(80);
  return { width, height };
}

describe('Playwright xterm.js Screenshots, Browser Reconnect & Interactive TUI', () => {
  let app: TerminalBridgeApp;
  let httpMcp: ReturnType<typeof mountStreamableHttpMcp>;
  let baseUrl: string;
  const authToken = 'screenshot-test-token';

  beforeAll(async () => {
    const config = loadConfig({
      host: '127.0.0.1',
      port: 0,
      authToken,
      screenshot: {
        width: 1100,
        height: 700,
        deviceScaleFactor: 1,
        outputDir: path.join(PROJECT_ROOT, 'screenshots'),
        autoLaunch: true,
        channel: '',
        headless: true,
        settleMs: 100,
      },
    });

    app = createTerminalBridgeApp({ config });
    const backend = new LocalTerminalBridgeBackend(app.terminalManager, app.screenshotManager);
    httpMcp = mountStreamableHttpMcp(app.app, config, backend, '/mcp');
    baseUrl = await app.start();
  });

  afterAll(async () => {
    await httpMcp.closeAll();
    await app.stop();
  });

  it('shares the same persistent session between browser Socket.IO and MCP without auth, and supports browser reconnection', async () => {
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`));
    const client = new Client({ name: 'vitest-shared-client', version: '1.0.0' });
    await client.connect(transport);

    let socket1: Socket | null = null;
    let socket2: Socket | null = null;

    try {
      const createdRes = await client.callTool({
        name: 'terminal_create',
        arguments: { shell: 'cmd', cols: 100, rows: 30 },
      });
      const created = JSON.parse(
        (createdRes.content[0] as { text: string }).text,
      ) as { sessionId: string; pid: number };
      const sessionId = created.sessionId;

      // Connect browser Socket.IO client #1 to the MCP-created session without token
      socket1 = ioClient(baseUrl, { transports: ['websocket'] });
      await new Promise<void>((resolve) => socket1!.on('connect', () => resolve()));

      const liveChunks: string[] = [];
      socket1.on('terminal:data', (payload: { sessionId: string; data: string }) => {
        if (payload.sessionId === sessionId) liveChunks.push(payload.data);
      });

      const attachAck1 = await new Promise<{ ok: boolean; session: { pid: number } }>((resolve) => {
        socket1!.emit('terminal:attach', { sessionId, mode: 'dashboard' }, resolve);
      });
      expect(attachAck1.ok).toBe(true);
      expect(attachAck1.session.pid).toBe(created.pid);

      // Send command via MCP -> browser socket receives real-time output
      await client.callTool({
        name: 'terminal_write',
        arguments: { sessionId, text: 'echo SHARED_SESSION_123', appendNewline: true },
      });

      const deadline1 = Date.now() + 8000;
      while (Date.now() < deadline1 && !liveChunks.join('').includes('SHARED_SESSION_123')) {
        await new Promise((r) => setTimeout(r, 80));
      }
      expect(liveChunks.join('')).toContain('SHARED_SESSION_123');

      // Disconnect browser socket #1 -> PTY stays running -> MCP writes more output
      socket1.disconnect();
      socket1 = null;

      await client.callTool({
        name: 'terminal_write',
        arguments: { sessionId, text: 'echo WHILE_DISCONNECTED_456', appendNewline: true },
      });

      const deadlineRead = Date.now() + 8000;
      while (Date.now() < deadlineRead) {
        const readRes = await client.callTool({
          name: 'terminal_read',
          arguments: { sessionId },
        });
        if ((readRes.content[0] as { text: string }).text.includes('WHILE_DISCONNECTED_456')) break;
        await new Promise((r) => setTimeout(r, 100));
      }

      // Reconnect browser socket #2 -> replay events restore both messages
      socket2 = ioClient(baseUrl, { transports: ['websocket'] });
      await new Promise<void>((resolve) => socket2!.on('connect', () => resolve()));

      const attachAck2 = await new Promise<{
        ok: boolean;
        replayEvents: Array<{ type: string; data?: string }>;
      }>((resolve) => {
        socket2!.emit('terminal:attach', { sessionId, mode: 'dashboard' }, resolve);
      });
      expect(attachAck2.ok).toBe(true);
      const replayedText = attachAck2.replayEvents
        .filter((e) => e.type === 'data')
        .map((e) => e.data ?? '')
        .join('');
      expect(replayedText).toContain('SHARED_SESSION_123');
      expect(replayedText).toContain('WHILE_DISCONNECTED_456');

      await client.callTool({ name: 'terminal_close', arguments: { sessionId } });
    } finally {
      socket1?.disconnect();
      socket2?.disconnect();
      await client.close();
      await transport.close();
    }
  });

  it('launches an interactive TUI, captures real xterm.js PNG screenshots through MCP, and updates visuals on DOWN + ENTER', async () => {
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`));
    const client = new Client({ name: 'vitest-tui-client', version: '1.0.0' });
    await client.connect(transport);

    try {
      const createRes = await client.callTool({
        name: 'terminal_create',
        arguments: { shell: 'powershell', cols: 88, rows: 26 },
      });
      const { sessionId } = JSON.parse(
        (createRes.content[0] as { text: string }).text,
      ) as { sessionId: string };

      const fixturePath = path.join(PROJECT_ROOT, 'tests', 'fixtures', 'interactive-tui.mjs');
      await client.callTool({
        name: 'terminal_write',
        arguments: { sessionId, text: `node "${fixturePath}"`, appendNewline: true },
      });

      // Wait until the TUI renders its header text
      const deadline = Date.now() + 12_000;
      let tuiReady = false;
      while (Date.now() < deadline) {
        const readRes = await client.callTool({
          name: 'terminal_read',
          arguments: { sessionId },
        });
        const parsed = JSON.parse((readRes.content[0] as { text: string }).text) as { text: string };
        if (parsed.text.includes('TERMINALBRIDGE INTERACTIVE TUI TEST APP')) {
          tuiReady = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 120));
      }
      expect(tuiReady).toBe(true);

      // Capture screenshot #1 through MCP terminal_screenshot
      const shot1 = await client.callTool({
        name: 'terminal_screenshot',
        arguments: { sessionId, fullPage: false, includeTimestamp: true },
      });
      expect(shot1.isError).toBeFalsy();
      const img1 = shot1.content.find((c) => c.type === 'image') as
        | { type: 'image'; data: string; mimeType: string }
        | undefined;
      expect(img1).toBeDefined();
      expect(img1!.mimeType).toBe('image/png');
      const pngBuf1 = Buffer.from(img1!.data, 'base64');
      assertValidPng(pngBuf1);

      const meta1 = shot1.content.find((c) => c.type === 'text') as { text: string } | undefined;
      expect(meta1).toBeDefined();
      expect(JSON.parse(meta1!.text).sessionId).toBe(sessionId);

      // Verify terminal_status now reports Playwright renderer connected
      const statusRes = await client.callTool({
        name: 'terminal_status',
        arguments: { sessionId },
      });
      const statusObj = JSON.parse((statusRes.content[0] as { text: string }).text) as {
        playwrightRendererConnected: boolean;
        rendererConnected: boolean;
      };
      expect(statusObj.playwrightRendererConnected).toBe(true);
      expect(statusObj.rendererConnected).toBe(true);

      // Navigate TUI menu via DOWN + ENTER and capture screenshot #2
      await client.callTool({
        name: 'terminal_send_key',
        arguments: { sessionId, key: 'DOWN' },
      });
      await new Promise((r) => setTimeout(r, 150));
      await client.callTool({
        name: 'terminal_send_key',
        arguments: { sessionId, key: 'ENTER' },
      });

      const deadlineTuiUpdate = Date.now() + 6000;
      let activated = false;
      while (Date.now() < deadlineTuiUpdate) {
        const readRes = await client.callTool({
          name: 'terminal_read',
          arguments: { sessionId },
        });
        const parsed = JSON.parse((readRes.content[0] as { text: string }).text) as { text: string };
        if (parsed.text.includes('ACTIVATED: 2. Configure Network Bridge')) {
          activated = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(activated).toBe(true);

      const shot2 = await client.callTool({
        name: 'terminal_screenshot',
        arguments: { sessionId, fullPage: false, includeTimestamp: true },
      });
      const img2 = shot2.content.find((c) => c.type === 'image') as {
        type: 'image';
        data: string;
        mimeType: string;
      };
      const pngBuf2 = Buffer.from(img2.data, 'base64');
      assertValidPng(pngBuf2);

      // Screenshots MUST differ visually because highlighted row and status line changed!
      expect(Buffer.compare(pngBuf1, pngBuf2)).not.toBe(0);

      // Exit TUI via Ctrl+C and verify clean return
      await client.callTool({
        name: 'terminal_send_key',
        arguments: { sessionId, key: 'CTRL_C' },
      });

      const exitDeadline = Date.now() + 6000;
      let exited = false;
      while (Date.now() < exitDeadline) {
        const readRes = await client.callTool({
          name: 'terminal_read',
          arguments: { sessionId },
        });
        if ((readRes.content[0] as { text: string }).text.includes('TUI_EXITED_CLEANLY')) {
          exited = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(exited).toBe(true);

      await client.callTool({ name: 'terminal_close', arguments: { sessionId } });
    } finally {
      await client.close();
      await transport.close();
    }
  });

  it('renders the full dark dashboard UI, interacts with xterm.js in browser, captures screenshot preview, and updates settings', async () => {
    const { chromium } = await import('playwright');
    const browser = await chromium.launch({ channel: 'msedge', headless: true });
    const pageErrors: string[] = [];

    try {
      const page = await browser.newPage({ viewport: { width: 1366, height: 840 } });
      page.on('pageerror', (err) => pageErrors.push(err.message));

      await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#pill-server:has-text("Online")', { timeout: 10_000 });

      // Select CMD and click "+ New Terminal" in sidebar
      await page.selectOption('#select-shell', 'cmd');
      await page.click('#btn-create-session');

      // Wait for xterm.js to mount in the active tab
      await page.waitForSelector('#terminal-mount .xterm', { timeout: 10_000 });
      await page.waitForSelector('.tab-item.active', { timeout: 10_000 });

      // Type into the live browser xterm.js terminal and press Enter
      await page.click('#terminal-mount .xterm');
      await page.keyboard.type('echo UI_BROWSER_TYPED_777', { delay: 10 });
      await page.keyboard.press('Enter');

      // Confirm the backend session received the exact browser input
      const sessions = app.terminalManager.listSessions();
      expect(sessions.length).toBeGreaterThanOrEqual(1);
      const activeId = sessions[sessions.length - 1].sessionId;

      const deadline = Date.now() + 8000;
      let foundText = false;
      while (Date.now() < deadline) {
        const text = app.terminalManager.getSession(activeId).read().text;
        if (text.includes('UI_BROWSER_TYPED_777')) {
          foundText = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(foundText).toBe(true);

      // Click Screenshot button in the dashboard toolbar and verify preview panel updates
      await page.click('#btn-screenshot');
      const imgLocator = page.locator('.screenshot-frame img');
      await imgLocator.waitFor({ state: 'visible', timeout: 15_000 });
      const src = await imgLocator.getAttribute('src');
      expect(src).toMatch(/^data:image\/png;base64,/);

      // Open Settings modal and save
      await page.click('#btn-settings');
      await page.waitForSelector('#settings-form', { timeout: 5000 });
      await page.click('#settings-form button[type="submit"]');
      await page.waitForSelector('#settings-form', { state: 'detached', timeout: 5000 });

      // Clean up session from UI close button
      await page.click('#btn-close-session');
      await page.waitForSelector('#empty-state', { state: 'visible', timeout: 5000 });
      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  });
});
