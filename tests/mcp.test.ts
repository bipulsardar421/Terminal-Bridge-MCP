import fs from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTerminalBridgeApp, type TerminalBridgeApp } from '../src/app.js';
import { loadConfig, PROJECT_ROOT } from '../src/config/index.js';
import { LocalTerminalBridgeBackend, RemoteHttpBridgeBackend } from '../src/mcp/backend.js';
import { mountStreamableHttpMcp } from '../src/mcp/http-transport.js';

function parseTextToolPayload(result: { content: Array<{ type: string; text?: string }> }) {
  const textBlock = result.content.find((c) => c.type === 'text');
  if (!textBlock?.text) {
    throw new Error('Expected text content block in MCP tool result');
  }
  return JSON.parse(textBlock.text) as Record<string, unknown>;
}

describe('MCP Server, Tools, Schema Validation & Transports', () => {
  let app: TerminalBridgeApp;
  let httpMcp: ReturnType<typeof mountStreamableHttpMcp>;
  let baseUrl: string;
  const authToken = 'test-secret-token-for-mcp-http';

  beforeAll(async () => {
    const config = loadConfig({
      host: '127.0.0.1',
      port: 0,
      authToken,
      screenshot: {
        width: 1024,
        height: 640,
        deviceScaleFactor: 1,
        outputDir: path.join(PROJECT_ROOT, 'screenshots'),
        autoLaunch: false,
        channel: '',
        headless: true,
        settleMs: 80,
      },
    });

    let counter = () => 0;
    app = createTerminalBridgeApp({
      config,
      getMcpConnectionCount: () => counter(),
    });
    const backend = new LocalTerminalBridgeBackend(app.terminalManager, app.screenshotManager);
    httpMcp = mountStreamableHttpMcp(app.app, config, backend, '/mcp');
    counter = httpMcp.getActiveSessionCount;
    baseUrl = await app.start();
  });

  afterAll(async () => {
    await httpMcp.closeAll();
    await app.stop();
  });

  it('allows open unauthenticated access on Streamable HTTP /mcp and /api endpoints', async () => {
    const apiRes = await fetch(`${baseUrl}/api/sessions`, {
      headers: { Origin: 'https://example.com' },
    });
    expect(apiRes.status).toBe(200);
    expect(apiRes.headers.get('access-control-allow-origin')).toBe('https://example.com');
  });

  it('exposes all 12 tools over Streamable HTTP MCP without authorization headers, validates schemas, and handles terminal lifecycle', async () => {
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`));

    const client = new Client({ name: 'vitest-http-client', version: '1.0.0' });
    await client.connect(transport);

    try {
      const toolsList = await client.listTools();
      const toolNames = toolsList.tools.map((t) => t.name).sort();
      expect(toolNames).toEqual([
        'terminal_clear',
        'terminal_close',
        'terminal_create',
        'terminal_keyboard',
        'terminal_list',
        'terminal_mouse',
        'terminal_read',
        'terminal_resize',
        'terminal_screenshot',
        'terminal_send_key',
        'terminal_status',
        'terminal_write',
      ]);

      // 1. Validate schema rejection (missing required sessionId / invalid key / invalid mouse coords).
      const badSendKey = await client.callTool({
        name: 'terminal_send_key',
        arguments: { sessionId: 'tb_InvalidButFormat', key: 'NOT_A_REAL_KEY' },
      });
      expect(badSendKey.isError).toBe(true);

      const badMouse = await client.callTool({
        name: 'terminal_mouse',
        arguments: { sessionId: 'tb_InvalidButFormat', action: 'click', col: 5 },
      });
      expect(badMouse.isError).toBe(true);

      const missingSession = await client.callTool({
        name: 'terminal_status',
        arguments: { sessionId: 'tb_MissingSession12345' },
      });
      expect(missingSession.isError).toBe(true);

      // 2. Create session via MCP
      const createRes = await client.callTool({
        name: 'terminal_create',
        arguments: { shell: 'cmd', cols: 90, rows: 28 },
      });
      expect(createRes.isError).toBeFalsy();
      const created = parseTextToolPayload(
        createRes as { content: Array<{ type: string; text?: string }> },
      );
      const sessionId = created.sessionId as string;
      expect(sessionId).toMatch(/^tb_/);

      // 3. List sessions
      const listRes = await client.callTool({ name: 'terminal_list', arguments: {} });
      const listed = parseTextToolPayload(
        listRes as { content: Array<{ type: string; text?: string }> },
      );
      expect(listed.count).toBeGreaterThanOrEqual(1);

      // 4. Write command (must NOT auto-append newline unless appendNewline: true)
      const seqBeforePartial = parseTextToolPayload(
        (await client.callTool({
          name: 'terminal_read',
          arguments: { sessionId },
        })) as { content: Array<{ type: string; text?: string }> },
      ).seq as number;

      await client.callTool({
        name: 'terminal_write',
        arguments: { sessionId, text: 'echo MCP_HTTP_OK_77', appendNewline: false },
      });
      await new Promise((r) => setTimeout(r, 250));
      const partialText = String(
        parseTextToolPayload(
          (await client.callTool({
            name: 'terminal_read',
            arguments: { sessionId, since: seqBeforePartial },
          })) as { content: Array<{ type: string; text?: string }> },
        ).text ?? '',
      );
      expect(partialText).not.toContain('\nMCP_HTTP_OK_77');

      await client.callTool({
        name: 'terminal_send_key',
        arguments: { sessionId, key: 'ENTER' },
      });

      // 5. Read terminal output
      let readText = '';
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const readRes = await client.callTool({
          name: 'terminal_read',
          arguments: { sessionId, lines: 20 },
        });
        const readData = parseTextToolPayload(
          readRes as { content: Array<{ type: string; text?: string }> },
        );
        readText = String(readData.text ?? '');
        if (readText.includes('MCP_HTTP_OK_77')) break;
        await new Promise((r) => setTimeout(r, 120));
      }
      expect(readText).toContain('MCP_HTTP_OK_77');

      // 6. Test terminal_keyboard (sequence + shortcut) and REST /keyboard + /mouse endpoints
      const seqBeforeKb = parseTextToolPayload(
        (await client.callTool({
          name: 'terminal_read',
          arguments: { sessionId },
        })) as { content: Array<{ type: string; text?: string }> },
      ).seq as number;

      const kbRes = await client.callTool({
        name: 'terminal_keyboard',
        arguments: {
          sessionId,
          action: 'sequence',
          steps: [
            { type: 'text', text: 'echo KEYBOARD_MCP_99' },
            { type: 'wait', ms: 20 },
            { type: 'key', key: 'ENTER' },
          ],
        },
      });
      expect(kbRes.isError).toBeFalsy();

      let kbRead = '';
      const kbDeadline = Date.now() + 8000;
      while (Date.now() < kbDeadline) {
        const readData = parseTextToolPayload(
          (await client.callTool({
            name: 'terminal_read',
            arguments: { sessionId, since: seqBeforeKb },
          })) as { content: Array<{ type: string; text?: string }> },
        );
        kbRead = String(readData.text ?? '');
        if (kbRead.includes('KEYBOARD_MCP_99')) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(kbRead).toContain('KEYBOARD_MCP_99');

      const restKbRes = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/keyboard`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'shortcut', shortcut: 'Ctrl+L' }),
      });
      expect(restKbRes.status).toBe(200);

      const restMouseRes = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/mouse`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'click', col: 4, row: 4 }),
      });
      expect(restMouseRes.status).toBe(200);
      const restMouseJson = (await restMouseRes.json()) as { deliveredToPty: boolean; mode: string };
      expect(restMouseJson.deliveredToPty).toBe(false);

      const remoteBackend = new RemoteHttpBridgeBackend(baseUrl, authToken);
      const remoteKb = await remoteBackend.keyboard(sessionId, {
        action: 'press',
        key: 'SPACE',
      });
      expect(remoteKb.bytesWritten).toBe(1);
      const remoteMouse = await remoteBackend.mouse(sessionId, {
        action: 'click',
        col: 2,
        row: 2,
      });
      expect(remoteMouse.deliveredToPty).toBe(false);

      // 7. Resize and check status
      const resizeRes = await client.callTool({
        name: 'terminal_resize',
        arguments: { sessionId, cols: 110, rows: 34 },
      });
      const resized = parseTextToolPayload(
        resizeRes as { content: Array<{ type: string; text?: string }> },
      );
      expect(resized.cols).toBe(110);
      expect(resized.rows).toBe(34);

      const statusRes = await client.callTool({
        name: 'terminal_status',
        arguments: { sessionId },
      });
      const status = parseTextToolPayload(
        statusRes as { content: Array<{ type: string; text?: string }> },
      );
      expect(status.status).toBe('running');
      expect(status.rendererConnected).toBe(false);

      // 7. Verify meaningful error when no browser renderer is connected (autoLaunch=false here).
      const noRendererShot = await client.callTool({
        name: 'terminal_screenshot',
        arguments: { sessionId },
      });
      expect(noRendererShot.isError).toBe(true);
      const errPayload = parseTextToolPayload(
        noRendererShot as { content: Array<{ type: string; text?: string }> },
      );
      expect((errPayload.error as { code: string }).code).toBe('RENDERER_NOT_CONNECTED');

      // 8. Clear and close
      const clearRes = await client.callTool({
        name: 'terminal_clear',
        arguments: { sessionId },
      });
      expect(clearRes.isError).toBeFalsy();

      const closeRes = await client.callTool({
        name: 'terminal_close',
        arguments: { sessionId },
      });
      const closed = parseTextToolPayload(
        closeRes as { content: Array<{ type: string; text?: string }> },
      );
      expect(closed.status).toBe('closed');
    } finally {
      await transport.close();
      await client.close();
    }
  });

  it('connects over STDIO transport using built dist/mcp/stdio.js without stdout log corruption', async () => {
    const stdioEntry = path.join(PROJECT_ROOT, 'dist', 'mcp', 'stdio.js');
    expect(fs.existsSync(stdioEntry)).toBe(true);

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [stdioEntry],
      env: {
        ...process.env,
        PORT: '0',
        LOG_LEVEL: 'info',
        SCREENSHOT_AUTO_LAUNCH: 'false',
      },
      stderr: 'pipe',
    });

    const client = new Client({ name: 'vitest-stdio-client', version: '1.0.0' });
    await client.connect(transport);

    try {
      const tools = await client.listTools();
      const toolNames = tools.tools.map((t) => t.name);
      expect(tools.tools.length).toBe(12);
      expect(toolNames).toContain('terminal_keyboard');
      expect(toolNames).toContain('terminal_mouse');

      const createdRes = await client.callTool({
        name: 'terminal_create',
        arguments: { shell: 'powershell', cols: 90, rows: 26 },
      });
      const created = parseTextToolPayload(
        createdRes as { content: Array<{ type: string; text?: string }> },
      );
      const sessionId = created.sessionId as string;
      expect(sessionId).toMatch(/^tb_/);

      // Verify terminal_keyboard and terminal_mouse work over STDIO dist/mcp/stdio.js
      const tuiPath = path.join(PROJECT_ROOT, 'tests', 'fixtures', 'mouse-tui.mjs');
      await client.callTool({
        name: 'terminal_keyboard',
        arguments: {
          sessionId,
          action: 'type',
          text: `node "${tuiPath}"`,
          pressEnter: true,
        },
      });

      let tuiReady = false;
      const readyDeadline = Date.now() + 10_000;
      while (Date.now() < readyDeadline) {
        const readData = parseTextToolPayload(
          (await client.callTool({
            name: 'terminal_read',
            arguments: { sessionId },
          })) as { content: Array<{ type: string; text?: string }> },
        );
        if (String(readData.text ?? '').includes('TERMINALBRIDGE MOUSE + KEYBOARD TUI TEST')) {
          tuiReady = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(tuiReady).toBe(true);

      const statusData = parseTextToolPayload(
        (await client.callTool({
          name: 'terminal_status',
          arguments: { sessionId },
        })) as { content: Array<{ type: string; text?: string }> },
      );
      expect((statusData.modes as { mouseTracking: string }).mouseTracking).toBe('any');

      const moveData = parseTextToolPayload(
        (await client.callTool({
          name: 'terminal_mouse',
          arguments: { sessionId, action: 'move', col: 5, row: 4 },
        })) as { content: Array<{ type: string; text?: string }> },
      );
      expect(moveData.deliveredToPty).toBe(true);
      expect(moveData.sequencesSent).toEqual(['"\\u001b[<35;5;4M"']);

      await client.callTool({
        name: 'terminal_mouse',
        arguments: { sessionId, action: 'click', col: 10, row: 6 },
      });
      await client.callTool({
        name: 'terminal_mouse',
        arguments: { sessionId, action: 'scroll', col: 10, row: 6, scrollDirection: 'up', scrollAmount: 2 },
      });
      await client.callTool({
        name: 'terminal_keyboard',
        arguments: { sessionId, action: 'shortcut', shortcut: 'Shift+Tab' },
      });

      let updatedText = '';
      const updateDeadline = Date.now() + 6000;
      while (Date.now() < updateDeadline) {
        const readData = parseTextToolPayload(
          (await client.callTool({
            name: 'terminal_read',
            arguments: { sessionId },
          })) as { content: Array<{ type: string; text?: string }> },
        );
        updatedText = String(readData.text ?? '');
        if (
          updatedText.includes('BTN_B@10,6') &&
          updatedText.includes('SCROLL_COUNT: 2') &&
          updatedText.includes('LAST_KEY: SHIFT_TAB')
        ) {
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(updatedText).toContain('BTN_B@10,6');
      expect(updatedText).toContain('SCROLL_COUNT: 2');
      expect(updatedText).toContain('LAST_KEY: SHIFT_TAB');

      await client.callTool({
        name: 'terminal_keyboard',
        arguments: { sessionId, action: 'shortcut', shortcut: 'Ctrl+C' },
      });

      await client.callTool({
        name: 'terminal_close',
        arguments: { sessionId },
      });
    } finally {
      await client.close();
      await transport.close();
    }
  });
});
