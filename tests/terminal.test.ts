import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig, PROJECT_ROOT } from '../src/config/index.js';
import { parseShortcut, resolveKeySequence } from '../src/terminal/key-mapper.js';
import { encodeMouseSequence, isMouseEventTracked } from '../src/terminal/mouse-mapper.js';
import { TerminalManager } from '../src/terminal/terminal-manager.js';
import { VtModeTracker } from '../src/terminal/vt-modes.js';
import { TerminalBridgeError } from '../src/utils/errors.js';

async function waitForOutput(
  readFn: () => string,
  substring: string,
  timeoutMs = 12_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const output = readFn();
    if (output.includes(substring)) {
      return output;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for "${substring}". Output was:\n${readFn()}`);
}

describe('Terminal Engine & PTY Session Manager', () => {
  const managers: TerminalManager[] = [];

  function createManager(overrides: Parameters<typeof loadConfig>[0] = {}) {
    const config = loadConfig({
      port: 0,
      maxSessions: 5,
      ...overrides,
    });
    const manager = new TerminalManager(config);
    managers.push(manager);
    return manager;
  }

  afterEach(() => {
    while (managers.length > 0) {
      managers.pop()?.closeAll();
    }
  });

  it('creates a PowerShell session, runs a command, and reads output with cursor tracking', async () => {
    const manager = createManager();
    const session = manager.createSession({ shell: 'powershell', cols: 100, rows: 30 });

    expect(session.sessionId).toMatch(/^tb_[A-Za-z0-9_-]{12,}$/);
    expect(session.shell).toBe('powershell');
    expect(session.pid).toBeGreaterThan(0);
    expect(session.status).toBe('running');

    const initialSeq = session.read().seq;
    session.write('Write-Output "TB_PS_HELLO_42"', { appendNewline: true });

    const out = await waitForOutput(
      () => session.read({ since: initialSeq }).text,
      'TB_PS_HELLO_42',
    );
    expect(out).toContain('TB_PS_HELLO_42');

    const tail = session.read({ lines: 2 });
    expect(tail.seq).toBeGreaterThan(initialSeq);
  });

  it('creates a CMD session, executes echo, and supports Enter and Ctrl+C keys', async () => {
    const manager = createManager();
    const session = manager.createSession({ shell: 'cmd', cols: 80, rows: 24 });

    expect(session.shell).toBe('cmd');
    expect(session.pid).toBeGreaterThan(0);

    session.write('echo TB_CMD_WORKS_99', { appendNewline: false });
    session.sendKey({ key: 'ENTER' });

    await waitForOutput(() => session.read().text, 'TB_CMD_WORKS_99');

    // Run a blocking sleep/ping command and interrupt it cleanly with Ctrl+C.
    const beforeInterruptSeq = session.read().seq;
    session.write('ping -n 30 127.0.0.1', { appendNewline: true });
    await waitForOutput(
      () => session.read({ since: beforeInterruptSeq }).text,
      'Pinging 127.0.0.1',
    );

    session.sendKey({ key: 'CTRL_C' });
    await new Promise((r) => setTimeout(r, 400));

    const afterCtrlCSeq = session.read().seq;
    session.write('echo AFTER_CTRL_C_OK', { appendNewline: true });
    const recovered = await waitForOutput(
      () => session.read({ since: afterCtrlCSeq }).text,
      'AFTER_CTRL_C_OK',
    );
    expect(recovered).toContain('AFTER_CTRL_C_OK');
  });

  it('resizes terminal dimensions on the PTY and updates session metadata', async () => {
    const manager = createManager();
    const session = manager.createSession({ shell: 'powershell', cols: 80, rows: 24 });

    const resized = session.resize(132, 42);
    expect(resized).toEqual({ cols: 132, rows: 42 });
    expect(session.getSummary().cols).toBe(132);
    expect(session.getSummary().rows).toBe(42);

    const beforeSeq = session.read().seq;
    session.write('$Host.UI.RawUI.WindowSize.Width', { appendNewline: true });
    const out = await waitForOutput(() => session.read({ since: beforeSeq }).text, '132');
    expect(out).toContain('132');
  });

  it('supports multiple concurrent sessions, idempotency deduplication, and explicit closing', () => {
    const manager = createManager({ maxSessions: 3 });

    const s1 = manager.createSession({ shell: 'cmd', idempotencyKey: 'dedup-key-1' });
    const s1Dup = manager.createSession({ shell: 'cmd', idempotencyKey: 'dedup-key-1' });
    expect(s1Dup.sessionId).toBe(s1.sessionId);

    const s2 = manager.createSession({ shell: 'powershell' });
    const s3 = manager.createSession({ shell: 'cmd' });
    expect(manager.listSessions()).toHaveLength(3);

    expect(() => manager.createSession({ shell: 'cmd' })).toThrowError(TerminalBridgeError);

    const closed = manager.closeSession(s2.sessionId);
    expect(closed.status).toBe('closed');
    expect(manager.listSessions()).toHaveLength(2);
    expect(() => manager.getSession(s2.sessionId)).toThrowError(TerminalBridgeError);

    // Ensure closing all cleans up remaining sessions.
    manager.closeAll();
    expect(manager.listSessions()).toHaveLength(0);
    expect(s1.status).toBe('closed');
    expect(s3.status).toBe('closed');
  });

  it('rejects invalid or unknown session IDs and tracks process exit cleanup', async () => {
    const manager = createManager();

    expect(() => manager.getSession('bad-id')).toThrowError(/Invalid session ID/i);
    expect(() => manager.getSession('tb_DoesNotExist123456')).toThrowError(/not found/i);

    const session = manager.createSession({ shell: 'cmd' });
    session.write('exit 7', { appendNewline: true });

    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && session.status === 'running') {
      await new Promise((r) => setTimeout(r, 100));
    }

    expect(session.status).toBe('exited');
    expect(session.getSummary().exitCode).toBe(7);
  });

  it('enforces allowedCwdRoots and privileged approval gating when configured', async () => {
    const allowedRoot = path.join(PROJECT_ROOT, 'src');
    const manager = createManager({
      allowedCwdRoots: [allowedRoot],
      requirePrivilegedApproval: true,
    });

    expect(() =>
      manager.createSession({ shell: 'cmd', cwd: path.dirname(PROJECT_ROOT) }),
    ).toThrowError(/outside the allowed root/i);

    const session = manager.createSession({ shell: 'cmd', cwd: allowedRoot });
    expect(() =>
      session.write('rmdir /s /q C:\\temp_fake_dir', { appendNewline: true }),
    ).toThrowError(/requires user approval/i);

    const approvals = session.getPendingApprovals();
    expect(approvals).toHaveLength(1);
    session.rejectPendingInput(approvals[0].id);
    expect(session.getPendingApprovals()).toHaveLength(0);

    await expect(
      session.sendKeyboard({
        action: 'type',
        text: 'rmdir /s /q C:\\temp_fake_dir_kb',
        pressEnter: true,
      }),
    ).rejects.toThrowError(/requires user approval/i);
    expect(session.getPendingApprovals()).toHaveLength(1);
    session.rejectPendingInput(session.getPendingApprovals()[0].id);
  });

  it('tracks VT DEC private modes across chunk splits and resolves keyboard/mouse sequences cleanly', async () => {
    const tracker = new VtModeTracker();
    tracker.feed('\x1b[?1049h\x1b[?1');
    tracker.feed('h\x1b[?1003;1006h\x1b[?2004h');

    expect(tracker.getSnapshot()).toMatchObject({
      alternateScreen: true,
      applicationCursorKeys: true,
      mouseTracking: 'any',
      mouseEncoding: 'sgr',
      bracketedPaste: true,
    });

    tracker.feed('\x1bc');
    expect(tracker.getSnapshot().mouseTracking).toBe('none');
    expect(tracker.getSnapshot().applicationCursorKeys).toBe(false);

    expect(resolveKeySequence({ key: 'F2' })).toBe('\x1bOQ');
    expect(resolveKeySequence({ key: 'SHIFT_TAB' })).toBe('\x1b[Z');
    expect(resolveKeySequence({ key: 'UP', applicationCursorKeys: true })).toBe('\x1bOA');
    expect(resolveKeySequence({ key: 'RIGHT', modifiers: ['ctrl'] })).toBe('\x1b[1;5C');
    expect(parseShortcut('Ctrl+Shift+Right')).toEqual({
      key: 'Right',
      modifiers: ['ctrl', 'shift'],
    });
    expect(resolveKeySequence({ ...parseShortcut('Alt+x') })).toBe('\x1bx');

    expect(
      encodeMouseSequence({
        eventType: 'press',
        button: 'left',
        col: 12,
        row: 6,
        encoding: 'sgr',
      }),
    ).toBe('\x1b[<0;12;6M');
    expect(
      encodeMouseSequence({
        eventType: 'release',
        button: 'left',
        col: 12,
        row: 6,
        encoding: 'sgr',
      }),
    ).toBe('\x1b[<0;12;6m');
    expect(
      encodeMouseSequence({
        eventType: 'wheel',
        button: 'none',
        col: 5,
        row: 5,
        scrollDirection: 'up',
        modifiers: ['ctrl'],
        encoding: 'sgr',
      }),
    ).toBe('\x1b[<80;5;5M');
    expect(isMouseEventTracked('vt200', 'move', 'left')).toBe(false);
    expect(isMouseEventTracked('drag', 'move', 'left')).toBe(true);

    // Ensure sendPtyMouse does not inject garbage into a non-tracking plain shell.
    const manager = createManager();
    const session = manager.createSession({ shell: 'cmd', cols: 80, rows: 24 });
    const mouseRes = await session.sendPtyMouse({ action: 'click', col: 5, row: 5 });
    expect(mouseRes.deliveredToPty).toBe(false);
    expect(mouseRes.bytesWritten).toBe(0);

    const beforeKbSeq = session.read().seq;
    await session.sendKeyboard({
      action: 'type',
      text: 'echo KEYBOARD_ENGINE_OK',
      pressEnter: true,
    });
    const out = await waitForOutput(
      () => session.read({ since: beforeKbSeq }).text,
      'KEYBOARD_ENGINE_OK',
    );
    expect(out).toContain('KEYBOARD_ENGINE_OK');
  });
});
