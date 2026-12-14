import {
  apiRequest,
  createTerminalSocket,
  type AttachResponse,
  type PendingApproval,
  type SessionSummary,
  type ShellType,
} from './socket.js';
import { TerminalView } from './terminal.js';
import './styles.css';

interface ShellInfo {
  shell: ShellType;
  available: boolean;
  allowed: boolean;
  displayName: string;
}

interface PublicSettings {
  defaultShell: ShellType;
  defaultCwd: string;
  defaultCols: number;
  defaultRows: number;
  maxSessions: number;
  requirePrivilegedApproval: boolean;
  allowedCwdRoots: string[];
  allowedShells: ShellType[];
  screenshot: {
    width: number;
    height: number;
    deviceScaleFactor: number;
    settleMs: number;
  };
}

interface ScreenshotPreview {
  sessionId: string;
  dataUrl: string;
  capturedAt: string;
  width: number;
  height: number;
}

const params = new URLSearchParams(window.location.search);
const isRendererMode = params.get('renderer') === '1';
const rendererSessionId = params.get('sessionId') || '';

if (isRendererMode) {
  void startRendererMode(rendererSessionId);
} else {
  void startDashboardMode();
}

/**
 * Dedicated headless Playwright renderer mode:
 * Renders ONLY the xterm.js container for the target session at exact PTY dimensions.
 */
async function startRendererMode(sessionId: string): Promise<void> {
  document.body.classList.add('renderer-mode');
  const root = document.getElementById('app')!;
  root.innerHTML = `
    <div class="renderer-shell">
      <div id="terminal-capture-target"></div>
    </div>
  `;

  const container = document.getElementById('terminal-capture-target')!;
  const view = new TerminalView(container, {
    cols: 120,
    rows: 36,
    disableStdin: true,
    useWebgl: false,
  });

  const socket = createTerminalSocket();
  let attached = false;
  let renderedSeq = 0;
  let seqWaiters: Array<{ expectedSeq: number; resolve: () => void }> = [];

  const notifySeqWaiters = () => {
    const remaining: typeof seqWaiters = [];
    for (const waiter of seqWaiters) {
      if (renderedSeq >= waiter.expectedSeq) {
        waiter.resolve();
      } else {
        remaining.push(waiter);
      }
    }
    seqWaiters = remaining;
  };

  socket.on('terminal:data', (payload: { sessionId: string; data: string; seq: number }) => {
    if (payload.sessionId !== sessionId) return;
    void view.write(payload.data).then(() => {
      renderedSeq = Math.max(renderedSeq, payload.seq);
      notifySeqWaiters();
    });
  });

  socket.on('terminal:resize', (payload: { sessionId: string; cols: number; rows: number }) => {
    if (payload.sessionId !== sessionId) return;
    view.setDimensions(payload.cols, payload.rows);
  });

  socket.on('terminal:clear', (payload: { sessionId: string }) => {
    if (payload.sessionId !== sessionId) return;
    view.clear();
  });

  const attach = (): Promise<void> =>
    new Promise((resolve, reject) => {
      socket.emit(
        'terminal:attach',
        { sessionId, mode: 'playwright' },
        (res: AttachResponse) => {
          if (!res.ok || !res.session) {
            reject(new Error(res.error?.message || 'Failed to attach Playwright renderer'));
            return;
          }
          void view
            .resetAndReplay(res.replayEvents ?? [], res.session.cols, res.session.rows)
            .then(() => {
              renderedSeq = Math.max(renderedSeq, res.session!.outputSeq);
              attached = true;
              notifySeqWaiters();
              resolve();
            });
        },
      );
    });

  socket.on('connect', () => {
    if (sessionId) {
      void attach();
    }
  });

  if (socket.connected && sessionId) {
    await attach();
  }

  const bridge = {
    ready: false,
    syncAndWait: async ({
      cols,
      rows,
      expectedSeq,
      timeoutMs,
    }: {
      cols: number;
      rows: number;
      expectedSeq: number;
      timeoutMs: number;
    }) => {
      if (!attached) {
        await attach();
      }
      view.setDimensions(cols, rows);
      if (renderedSeq < expectedSeq) {
        await new Promise<void>((resolve) => {
          const timer = window.setTimeout(resolve, timeoutMs);
          seqWaiters.push({
            expectedSeq,
            resolve: () => {
              window.clearTimeout(timer);
              resolve();
            },
          });
        });
      }
      await view.waitForIdle();
    },
    getMetrics: () => view.getGridMetrics(container),
    scrollViewport: async (direction: 'up' | 'down', lines: number) => {
      const res = view.scrollViewport(direction, lines);
      await view.waitForIdle();
      return res;
    },
    handleNonTrackingMouse: async (options: {
      action: string;
      col: number;
      row: number;
      toCol?: number;
      toRow?: number;
    }) => {
      const res = view.handleNonTrackingMouse(options);
      await view.waitForIdle();
      return res;
    },
  };

  (window as unknown as { __TERMINAL_BRIDGE_RENDERER__: typeof bridge }).__TERMINAL_BRIDGE_RENDERER__ =
    bridge;

  if (sessionId) {
    await new Promise<void>((resolve) => {
      const timer = window.setInterval(() => {
        if (attached) {
          window.clearInterval(timer);
          resolve();
        }
      }, 25);
    });
  }
  bridge.ready = true;
}

/**
 * Full interactive dark developer dashboard mode.
 */
async function startDashboardMode(): Promise<void> {
  const root = document.getElementById('app')!;
  const socket = createTerminalSocket();

  const state = {
    connected: false,
    sessions: new Map<string, SessionSummary>(),
    activeSessionId: null as string | null,
    shells: [] as ShellInfo[],
    settings: null as PublicSettings | null,
    mcpConnections: 0,
    playwrightConnected: false,
    pendingApprovals: new Map<string, PendingApproval[]>(),
    screenshots: new Map<string, ScreenshotPreview>(),
    capturing: false,
    settingsOpen: false,
    autoFit: true,
    maximized: false,
    sidebarHidden: false,
    previewHidden: false,
    errorBanner: null as string | null,
  };

  let terminalView: TerminalView | null = null;
  let mountedSessionId: string | null = null;
  let fitTimer: number | null = null;

  const applyWorkspaceLayout = () => {
    const grid = document.getElementById('workspace-grid');
    if (!grid) return;
    grid.classList.toggle('maximized', state.maximized);
    grid.classList.toggle('hide-sidebar', state.sidebarHidden);
    grid.classList.toggle('hide-preview', state.previewHidden);

    const stage = document.getElementById('terminal-stage');
    if (stage) {
      stage.classList.toggle('manual-overflow', !state.autoFit);
    }

    const btnSidebar = document.getElementById('btn-toggle-sidebar');
    if (btnSidebar) btnSidebar.textContent = state.sidebarHidden ? 'Show Sessions' : 'Hide Sessions';
    const btnPreview = document.getElementById('btn-toggle-preview');
    if (btnPreview) btnPreview.textContent = state.previewHidden ? 'Show Preview' : 'Hide Preview';
  };

  const fitActiveTerminal = () => {
    if (!state.autoFit || !terminalView || !mountedSessionId) return;
    const session = state.sessions.get(mountedSessionId);
    if (!session || session.status !== 'running') return;
    const mountEl = document.getElementById('terminal-mount');
    if (!mountEl || mountEl.clientWidth < 80 || mountEl.clientHeight < 40) return;

    const fitted = terminalView.fit();
    if (fitted) {
      session.cols = fitted.cols;
      session.rows = fitted.rows;
      const colsInput = document.getElementById('resize-cols') as HTMLInputElement | null;
      const rowsInput = document.getElementById('resize-rows') as HTMLInputElement | null;
      if (colsInput) colsInput.value = String(fitted.cols);
      if (rowsInput) rowsInput.value = String(fitted.rows);
    }
  };

  const scheduleFit = (delayMs = 30) => {
    if (!state.autoFit) return;
    if (fitTimer !== null) {
      window.clearTimeout(fitTimer);
    }
    fitTimer = window.setTimeout(() => {
      fitTimer = null;
      requestAnimationFrame(() => fitActiveTerminal());
    }, delayMs);
  };

  const renderAppShell = () => {
    root.innerHTML = `
      <div class="dashboard-shell">
        <header class="app-header">
          <div class="brand">
            <span class="brand-mark">&gt;_</span>
            <span>TerminalBridge MCP</span>
          </div>
          <div class="header-status-group">
            <span class="status-pill" id="pill-server"><span class="dot"></span><span>Connecting...</span></span>
            <span class="status-pill" id="pill-mcp"><span class="dot"></span><span>MCP: 0 clients</span></span>
            <span class="status-pill" id="pill-renderer"><span class="dot"></span><span>Playwright: idle</span></span>
            <button id="btn-toggle-sidebar" type="button">Hide Sessions</button>
            <button id="btn-toggle-preview" type="button">Hide Preview</button>
            <button id="btn-settings" type="button">Settings</button>
          </div>
        </header>

        <div class="workspace-grid" id="workspace-grid">
          <aside class="sidebar">
            <div class="panel-section">
              <h3 class="panel-title">New Terminal Session</h3>
              <form class="create-form" id="create-session-form">
                <select id="select-shell" aria-label="Shell"></select>
                <input id="input-cwd" type="text" placeholder="Working directory (optional)" />
                <button id="btn-create-session" class="primary" type="submit">+ New Terminal</button>
              </form>
            </div>
            <div class="panel-section" style="border-bottom:none;padding-bottom:4px;">
              <h3 class="panel-title" style="margin:0;">Active Sessions</h3>
            </div>
            <div class="session-list" id="session-list"></div>
          </aside>

          <main class="main-panel">
            <div class="tabs-bar" id="tabs-bar"></div>
            <div class="terminal-toolbar" id="terminal-toolbar"></div>
            <div id="banners-host"></div>
            <div class="terminal-stage" id="terminal-stage">
              <div class="empty-state" id="empty-state">
                <strong>No terminal session selected</strong>
                <span>Create a PowerShell, CMD, or WSL session from the sidebar to begin.</span>
              </div>
              <div id="terminal-mount" style="display:none;"></div>
            </div>
          </main>

          <aside class="screenshot-panel">
            <div class="screenshot-header">
              <h3 class="panel-title" style="margin:0;">Screenshot Preview</h3>
              <button id="btn-capture-side" type="button">Capture PNG</button>
            </div>
            <div class="screenshot-body" id="screenshot-body">
              <div class="screenshot-frame">
                <span style="color:var(--text-muted);font-size:12px;">No screenshot captured yet</span>
              </div>
            </div>
          </aside>
        </div>
      </div>
      <div id="settings-modal-root"></div>
    `;

    document.getElementById('btn-settings')!.addEventListener('click', () => {
      state.settingsOpen = true;
      renderSettingsModal();
    });

    document.getElementById('btn-toggle-sidebar')!.addEventListener('click', () => {
      state.maximized = false;
      state.sidebarHidden = !state.sidebarHidden;
      applyWorkspaceLayout();
      scheduleFit(20);
    });

    document.getElementById('btn-toggle-preview')!.addEventListener('click', () => {
      state.maximized = false;
      state.previewHidden = !state.previewHidden;
      applyWorkspaceLayout();
      scheduleFit(20);
    });

    document.getElementById('btn-capture-side')!.addEventListener('click', () => {
      void triggerCapture();
    });

    const stageEl = document.getElementById('terminal-stage')!;
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => scheduleFit(40));
      ro.observe(stageEl);
    }
    window.addEventListener('resize', () => scheduleFit(40));
    if (document.fonts?.ready) {
      void document.fonts.ready.then(() => scheduleFit(40));
    }

    document.getElementById('create-session-form')!.addEventListener('submit', (e) => {
      e.preventDefault();
      const shell = (document.getElementById('select-shell') as HTMLSelectElement).value as ShellType;
      const cwd = (document.getElementById('input-cwd') as HTMLInputElement).value.trim();
      createNewSession(shell, cwd || undefined);
    });
  };

  const updateHeaderPills = () => {
    const serverPill = document.getElementById('pill-server');
    const mcpPill = document.getElementById('pill-mcp');
    const rendererPill = document.getElementById('pill-renderer');
    if (serverPill) {
      serverPill.innerHTML = `<span class="dot ${state.connected ? 'ok' : 'err'}"></span><span>Server: ${
        state.connected ? 'Online' : 'Disconnected'
      }</span>`;
    }
    if (mcpPill) {
      mcpPill.innerHTML = `<span class="dot ${state.mcpConnections > 0 ? 'ok' : 'warn'}"></span><span>MCP HTTP: ${
        state.mcpConnections
      }</span>`;
    }
    if (rendererPill) {
      rendererPill.innerHTML = `<span class="dot ${state.playwrightConnected ? 'ok' : ''}"></span><span>Playwright: ${
        state.playwrightConnected ? 'Ready' : 'Idle'
      }</span>`;
    }
  };

  const populateShellOptions = () => {
    const select = document.getElementById('select-shell') as HTMLSelectElement | null;
    if (!select) return;
    select.innerHTML = '';
    for (const sh of state.shells) {
      const opt = document.createElement('option');
      opt.value = sh.shell;
      opt.textContent = sh.available
        ? `${sh.displayName} (${sh.shell})`
        : `${sh.displayName} (${sh.shell}) [unavailable]`;
      opt.disabled = !sh.available || !sh.allowed;
      if (state.settings?.defaultShell === sh.shell && !opt.disabled) {
        opt.selected = true;
      }
      select.appendChild(opt);
    }
    const cwdInput = document.getElementById('input-cwd') as HTMLInputElement | null;
    if (cwdInput && !cwdInput.value && state.settings?.defaultCwd) {
      cwdInput.placeholder = state.settings.defaultCwd;
    }
  };

  const statusDotClass = (status: SessionSummary['status']) => {
    if (status === 'running') return 'ok';
    if (status === 'exited') return 'warn';
    return 'err';
  };

  const renderSessionLists = () => {
    const listEl = document.getElementById('session-list');
    const tabsEl = document.getElementById('tabs-bar');
    if (!listEl || !tabsEl) return;

    const sessions = Array.from(state.sessions.values());
    listEl.innerHTML = '';
    tabsEl.innerHTML = '';

    if (sessions.length === 0) {
      listEl.innerHTML =
        '<div style="color:var(--text-muted);font-size:12px;padding:8px;">No active terminal sessions.</div>';
    }

    for (const session of sessions) {
      const isActive = session.sessionId === state.activeSessionId;

      const card = document.createElement('div');
      card.className = `session-card ${isActive ? 'active' : ''}`;
      card.innerHTML = `
        <div class="session-card-top">
          <span class="session-shell-badge">${session.shell.toUpperCase()} · PID ${session.pid}</span>
          <span class="status-pill" style="padding:1px 6px;"><span class="dot ${statusDotClass(
            session.status,
          )}"></span><span>${session.status}</span></span>
        </div>
        <div class="session-meta" title="${session.cwd}">${session.cwd}</div>
        <div class="session-meta">${session.cols}x${session.rows} · ${session.sessionId.slice(0, 12)}</div>
      `;
      card.addEventListener('click', () => selectSession(session.sessionId));
      listEl.appendChild(card);

      const tab = document.createElement('div');
      tab.className = `tab-item ${isActive ? 'active' : ''}`;
      tab.innerHTML = `
        <span class="dot ${statusDotClass(session.status)}"></span>
        <span>${session.shell} (${session.pid})</span>
        <button class="tab-close" title="Close session" type="button">&times;</button>
      `;
      tab.addEventListener('click', (e) => {
        if ((e.target as HTMLElement).classList.contains('tab-close')) {
          e.stopPropagation();
          closeSession(session.sessionId);
          return;
        }
        selectSession(session.sessionId);
      });
      tabsEl.appendChild(tab);
    }
  };

  const renderToolbarAndBanners = () => {
    const toolbar = document.getElementById('terminal-toolbar');
    const banners = document.getElementById('banners-host');
    if (!toolbar || !banners) return;

    const session = state.activeSessionId ? state.sessions.get(state.activeSessionId) : null;
    if (!session) {
      toolbar.innerHTML = '<span style="color:var(--text-muted);">No active session</span>';
      banners.innerHTML = state.errorBanner
        ? `<div class="banner error"><span>${state.errorBanner}</span><button id="dismiss-err" type="button">Dismiss</button></div>`
        : '';
      document.getElementById('dismiss-err')?.addEventListener('click', () => {
        state.errorBanner = null;
        renderToolbarAndBanners();
      });
      return;
    }

    toolbar.innerHTML = `
      <div class="toolbar-group">
        <span class="mono-badge">${session.shell} · PID ${session.pid}</span>
        <span class="mono-badge" title="${session.cwd}">${session.cwd}</span>
        <span class="status-pill"><span class="dot ${statusDotClass(session.status)}"></span><span>${
          session.status
        }${session.exitCode !== null ? ` (code ${session.exitCode})` : ''}</span></span>
      </div>
      <div class="toolbar-group">
        <input id="resize-cols" class="dim-input" type="number" min="20" max="400" value="${session.cols}" title="Columns" />
        <span style="color:var(--text-muted);">×</span>
        <input id="resize-rows" class="dim-input" type="number" min="5" max="150" value="${session.rows}" title="Rows" />
        <button id="btn-resize-apply" type="button">Resize</button>
        <button id="btn-fit" type="button">Fit</button>
        <button id="btn-maximize" type="button" title="Maximize terminal pane">${
          state.maximized ? 'Restore' : 'Maximize'
        }</button>
        <button id="btn-ctrl-c" type="button" title="Send Ctrl+C">Ctrl+C</button>
        <button id="btn-clear" type="button">Clear</button>
        <button id="btn-screenshot" class="primary" type="button" ${
          state.capturing ? 'disabled' : ''
        }>${state.capturing ? 'Capturing...' : 'Screenshot'}</button>
        <button id="btn-close-session" class="danger" type="button">Close</button>
      </div>
    `;

    document.getElementById('btn-resize-apply')!.addEventListener('click', () => {
      const cols = Number.parseInt(
        (document.getElementById('resize-cols') as HTMLInputElement).value,
        10,
      );
      const rows = Number.parseInt(
        (document.getElementById('resize-rows') as HTMLInputElement).value,
        10,
      );
      if (cols >= 20 && rows >= 5) {
        state.autoFit = false;
        applyWorkspaceLayout();
        socket.emit('terminal:resize', { sessionId: session.sessionId, cols, rows });
      }
    });

    document.getElementById('btn-fit')!.addEventListener('click', () => {
      state.autoFit = true;
      applyWorkspaceLayout();
      fitActiveTerminal();
    });

    document.getElementById('btn-maximize')!.addEventListener('click', () => {
      state.maximized = !state.maximized;
      if (state.maximized) {
        state.autoFit = true;
      }
      applyWorkspaceLayout();
      renderToolbarAndBanners();
      scheduleFit(20);
    });

    document.getElementById('btn-ctrl-c')!.addEventListener('click', () => {
      socket.emit('terminal:input', { sessionId: session.sessionId, data: '\x03' });
      terminalView?.focus();
    });

    document.getElementById('btn-clear')!.addEventListener('click', () => {
      void apiRequest(`/api/sessions/${session.sessionId}/clear`, { method: 'POST' });
    });

    document.getElementById('btn-screenshot')!.addEventListener('click', () => {
      void triggerCapture();
    });

    document.getElementById('btn-close-session')!.addEventListener('click', () => {
      closeSession(session.sessionId);
    });

    const bannerParts: string[] = [];
    if (state.errorBanner) {
      bannerParts.push(
        `<div class="banner error"><span>${escapeHtml(state.errorBanner)}</span><button id="dismiss-err" type="button">Dismiss</button></div>`,
      );
    }
    if (session.status === 'exited') {
      bannerParts.push(
        `<div class="banner error"><span>Process exited with code ${
          session.exitCode ?? 'unknown'
        }. Output remains readable.</span></div>`,
      );
    }
    const approvals = state.pendingApprovals.get(session.sessionId) ?? [];
    for (const apr of approvals) {
      bannerParts.push(`
        <div class="banner approval">
          <span><strong>Approval Required:</strong> ${escapeHtml(apr.reason)} — <code>${escapeHtml(
            apr.command,
          )}</code></span>
          <span class="toolbar-group">
            <button data-approve="${apr.id}" class="primary" type="button">Approve</button>
            <button data-reject="${apr.id}" class="danger" type="button">Reject</button>
          </span>
        </div>
      `);
    }
    banners.innerHTML = bannerParts.join('');

    document.getElementById('dismiss-err')?.addEventListener('click', () => {
      state.errorBanner = null;
      renderToolbarAndBanners();
    });

    banners.querySelectorAll('[data-approve]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const approvalId = (btn as HTMLElement).dataset.approve!;
        socket.emit('terminal:approval', {
          sessionId: session.sessionId,
          approvalId,
          approve: true,
        });
      });
    });

    banners.querySelectorAll('[data-reject]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const approvalId = (btn as HTMLElement).dataset.reject!;
        socket.emit('terminal:approval', {
          sessionId: session.sessionId,
          approvalId,
          approve: false,
        });
      });
    });
  };

  const renderScreenshotPanel = () => {
    const body = document.getElementById('screenshot-body');
    if (!body) return;
    const preview = state.activeSessionId
      ? state.screenshots.get(state.activeSessionId)
      : undefined;

    if (!preview) {
      body.innerHTML = `
        <div class="screenshot-frame">
          <span style="color:var(--text-muted);font-size:12px;">Click "Capture PNG" or call MCP terminal_screenshot</span>
        </div>
      `;
      return;
    }

    body.innerHTML = `
      <div class="screenshot-frame">
        <img src="${preview.dataUrl}" alt="Terminal screenshot" />
      </div>
      <div class="screenshot-meta">
        <span>Session: ${preview.sessionId}</span>
        <span>Captured: ${new Date(preview.capturedAt).toLocaleTimeString()}</span>
        <span>Resolution: ${preview.width} × ${preview.height} px</span>
      </div>
    `;
  };

  const renderSettingsModal = () => {
    const modalRoot = document.getElementById('settings-modal-root');
    if (!modalRoot) return;
    if (!state.settingsOpen || !state.settings) {
      modalRoot.innerHTML = '';
      return;
    }

    const s = state.settings;
    modalRoot.innerHTML = `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal-card">
          <div class="modal-header">
            <h3 style="margin:0;">TerminalBridge Settings</h3>
            <button id="btn-close-settings" type="button">Close</button>
          </div>
          <form id="settings-form" class="settings-grid">
            <div class="field">
              <label>Default Shell</label>
              <select id="set-shell">
                ${(['powershell', 'pwsh', 'cmd', 'wsl'] as ShellType[])
                  .map(
                    (sh) =>
                      `<option value="${sh}" ${s.defaultShell === sh ? 'selected' : ''}>${sh}</option>`,
                  )
                  .join('')}
              </select>
            </div>
            <div class="field">
              <label>Max Concurrent Sessions</label>
              <input id="set-max-sessions" type="number" min="1" max="50" value="${s.maxSessions}" />
            </div>
            <div class="field full">
              <label>Default Working Directory</label>
              <input id="set-cwd" type="text" value="${escapeHtml(s.defaultCwd)}" />
            </div>
            <div class="field">
              <label>Default Columns</label>
              <input id="set-cols" type="number" min="20" max="400" value="${s.defaultCols}" />
            </div>
            <div class="field">
              <label>Default Rows</label>
              <input id="set-rows" type="number" min="5" max="150" value="${s.defaultRows}" />
            </div>
            <div class="field">
              <label>Screenshot Width (px)</label>
              <input id="set-ss-width" type="number" min="320" max="3840" value="${s.screenshot.width}" />
            </div>
            <div class="field">
              <label>Screenshot Height (px)</label>
              <input id="set-ss-height" type="number" min="200" max="2160" value="${s.screenshot.height}" />
            </div>
            <div class="field full">
              <label>Allowed CWD Roots (comma-separated; blank = unrestricted)</label>
              <input id="set-cwd-roots" type="text" value="${escapeHtml(s.allowedCwdRoots.join(', '))}" />
            </div>
            <div class="field full">
              <label class="checkbox-row">
                <input id="set-approval" type="checkbox" ${s.requirePrivilegedApproval ? 'checked' : ''} />
                <span>Require approval before executing privileged/destructive commands</span>
              </label>
            </div>
            <div class="field full" style="flex-direction:row;justify-content:flex-end;gap:8px;margin-top:6px;">
              <button id="btn-cancel-settings" type="button">Cancel</button>
              <button class="primary" type="submit">Save Settings</button>
            </div>
          </form>
        </div>
      </div>
    `;

    const close = () => {
      state.settingsOpen = false;
      renderSettingsModal();
    };
    document.getElementById('btn-close-settings')!.addEventListener('click', close);
    document.getElementById('btn-cancel-settings')!.addEventListener('click', close);
    document.getElementById('settings-form')!.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const rootsRaw = (document.getElementById('set-cwd-roots') as HTMLInputElement).value;
        const payload = {
          defaultShell: (document.getElementById('set-shell') as HTMLSelectElement).value,
          defaultCwd: (document.getElementById('set-cwd') as HTMLInputElement).value.trim(),
          defaultCols: Number.parseInt(
            (document.getElementById('set-cols') as HTMLInputElement).value,
            10,
          ),
          defaultRows: Number.parseInt(
            (document.getElementById('set-rows') as HTMLInputElement).value,
            10,
          ),
          maxSessions: Number.parseInt(
            (document.getElementById('set-max-sessions') as HTMLInputElement).value,
            10,
          ),
          requirePrivilegedApproval: (
            document.getElementById('set-approval') as HTMLInputElement
          ).checked,
          allowedCwdRoots: rootsRaw
            .split(',')
            .map((v) => v.trim())
            .filter(Boolean),
          screenshot: {
            width: Number.parseInt(
              (document.getElementById('set-ss-width') as HTMLInputElement).value,
              10,
            ),
            height: Number.parseInt(
              (document.getElementById('set-ss-height') as HTMLInputElement).value,
              10,
            ),
          },
        };
        const res = await apiRequest<{ settings: PublicSettings }>('/api/settings', {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
        state.settings = res.settings;
        populateShellOptions();
        close();
      } catch (err) {
        state.errorBanner = err instanceof Error ? err.message : String(err);
        renderToolbarAndBanners();
      }
    });
  };

  const mountTerminalForSession = (sessionId: string) => {
    const emptyEl = document.getElementById('empty-state')!;
    const mountEl = document.getElementById('terminal-mount')!;
    const session = state.sessions.get(sessionId);
    if (!session) {
      emptyEl.style.display = 'flex';
      mountEl.style.display = 'none';
      return;
    }

    emptyEl.style.display = 'none';
    mountEl.style.display = 'block';

    if (mountedSessionId && mountedSessionId !== sessionId) {
      socket.emit('terminal:detach', { sessionId: mountedSessionId });
    }

    terminalView?.dispose();
    mountEl.innerHTML = '';

    terminalView = new TerminalView(mountEl, {
      cols: session.cols,
      rows: session.rows,
      useWebgl: false,
      onData: (data) => {
        socket.emit('terminal:input', { sessionId, data });
      },
      onResize: ({ cols, rows }) => {
        socket.emit('terminal:resize', { sessionId, cols, rows });
      },
    });
    mountedSessionId = sessionId;

    socket.emit('terminal:attach', { sessionId, mode: 'dashboard' }, (res: AttachResponse) => {
      if (!res.ok || !res.session) {
        state.errorBanner = res.error?.message || 'Failed to attach to terminal session';
        renderToolbarAndBanners();
        return;
      }
      state.sessions.set(sessionId, res.session);
      state.pendingApprovals.set(sessionId, res.pendingApprovals ?? []);
      void terminalView
        ?.resetAndReplay(res.replayEvents ?? [], res.session.cols, res.session.rows)
        .then(() => {
          if (state.autoFit) {
            scheduleFit(0);
          }
        });
      terminalView?.focus();
      renderToolbarAndBanners();
    });
  };

  const selectSession = (sessionId: string) => {
    state.activeSessionId = sessionId;
    renderSessionLists();
    renderToolbarAndBanners();
    renderScreenshotPanel();
    mountTerminalForSession(sessionId);
  };

  const createNewSession = (shell: ShellType, cwd?: string) => {
    socket.emit(
      'terminal:create',
      {
        shell,
        ...(cwd ? { cwd } : {}),
        cols: state.settings?.defaultCols,
        rows: state.settings?.defaultRows,
      },
      (res: { ok: boolean; session?: SessionSummary; error?: { message: string } }) => {
        if (!res.ok || !res.session) {
          state.errorBanner = res.error?.message || 'Failed to create terminal session';
          renderToolbarAndBanners();
          return;
        }
        state.sessions.set(res.session.sessionId, res.session);
        selectSession(res.session.sessionId);
      },
    );
  };

  const closeSession = (sessionId: string) => {
    socket.emit('terminal:close', { sessionId });
  };

  const triggerCapture = async () => {
    if (!state.activeSessionId || state.capturing) return;
    state.capturing = true;
    renderToolbarAndBanners();
    try {
      if (state.maximized) {
        state.maximized = false;
        state.previewHidden = false;
        applyWorkspaceLayout();
        scheduleFit(20);
      }
      const result = await apiRequest<{
        sessionId: string;
        dataUrl: string;
        timestamp: string;
        width: number;
        height: number;
      }>(`/api/sessions/${state.activeSessionId}/screenshot`, {
        method: 'POST',
        body: JSON.stringify({ fullPage: false, includeTimestamp: true }),
      });
      state.screenshots.set(result.sessionId, {
        sessionId: result.sessionId,
        dataUrl: result.dataUrl,
        capturedAt: result.timestamp,
        width: result.width,
        height: result.height,
      });
      renderScreenshotPanel();
    } catch (err) {
      state.errorBanner = err instanceof Error ? err.message : String(err);
      renderToolbarAndBanners();
    } finally {
      state.capturing = false;
      renderToolbarAndBanners();
    }
  };

  const refreshInitialData = async () => {
    const [meta, sessionsRes] = await Promise.all([
      apiRequest<{
        shells: ShellInfo[];
        settings: PublicSettings;
        screenshotEngine: { browserConnected: boolean };
        mcpConnections: number;
      }>('/api/meta'),
      apiRequest<{ sessions: SessionSummary[] }>('/api/sessions'),
    ]);

    state.shells = meta.shells;
    state.settings = meta.settings;
    state.mcpConnections = meta.mcpConnections;
    state.playwrightConnected = meta.screenshotEngine.browserConnected;

    state.sessions.clear();
    for (const s of sessionsRes.sessions) {
      state.sessions.set(s.sessionId, s);
    }

    populateShellOptions();
    updateHeaderPills();
    renderSessionLists();

    if (state.activeSessionId && state.sessions.has(state.activeSessionId)) {
      mountTerminalForSession(state.activeSessionId);
    } else if (sessionsRes.sessions.length > 0) {
      selectSession(sessionsRes.sessions[0].sessionId);
    } else {
      renderToolbarAndBanners();
      renderScreenshotPanel();
    }
  };

  socket.on('connect', () => {
    state.connected = true;
    updateHeaderPills();
    void refreshInitialData();
  });

  socket.on('disconnect', () => {
    state.connected = false;
    updateHeaderPills();
  });

  socket.on('terminal:created', (summary: SessionSummary) => {
    state.sessions.set(summary.sessionId, summary);
    renderSessionLists();
    if (!state.activeSessionId) {
      selectSession(summary.sessionId);
    }
  });

  socket.on('terminal:data', (payload: { sessionId: string; data: string }) => {
    if (payload.sessionId === state.activeSessionId) {
      void terminalView?.write(payload.data);
    }
  });

  socket.on('terminal:resize', (payload: { sessionId: string; cols: number; rows: number }) => {
    const existing = state.sessions.get(payload.sessionId);
    if (existing) {
      existing.cols = payload.cols;
      existing.rows = payload.rows;
    }
    if (payload.sessionId === state.activeSessionId) {
      terminalView?.setDimensions(payload.cols, payload.rows);
      renderToolbarAndBanners();
    }
    renderSessionLists();
  });

  socket.on('terminal:clear', (payload: { sessionId: string }) => {
    if (payload.sessionId === state.activeSessionId) {
      terminalView?.clear();
    }
  });

  socket.on('terminal:status', (summary: SessionSummary) => {
    state.sessions.set(summary.sessionId, summary);
    state.playwrightConnected = Array.from(state.sessions.values()).some(
      (s) => s.playwrightRendererConnected,
    );
    updateHeaderPills();
    renderSessionLists();
    if (summary.sessionId === state.activeSessionId) {
      renderToolbarAndBanners();
    }
  });

  socket.on('terminal:exit', (payload: { sessionId: string; exitCode: number }) => {
    const s = state.sessions.get(payload.sessionId);
    if (s) {
      s.status = 'exited';
      s.exitCode = payload.exitCode;
    }
    renderSessionLists();
    if (payload.sessionId === state.activeSessionId) {
      renderToolbarAndBanners();
    }
  });

  socket.on('terminal:closed', (payload: { sessionId: string }) => {
    state.sessions.delete(payload.sessionId);
    state.pendingApprovals.delete(payload.sessionId);
    if (state.activeSessionId === payload.sessionId) {
      terminalView?.dispose();
      terminalView = null;
      mountedSessionId = null;
      const next = Array.from(state.sessions.keys())[0] ?? null;
      state.activeSessionId = next;
      if (next) {
        selectSession(next);
        return;
      }
      document.getElementById('empty-state')!.style.display = 'flex';
      document.getElementById('terminal-mount')!.style.display = 'none';
    }
    renderSessionLists();
    renderToolbarAndBanners();
    renderScreenshotPanel();
  });

  socket.on('terminal:approval_required', (approval: PendingApproval) => {
    const list = state.pendingApprovals.get(approval.sessionId) ?? [];
    list.push(approval);
    state.pendingApprovals.set(approval.sessionId, list);
    if (approval.sessionId === state.activeSessionId) {
      renderToolbarAndBanners();
    }
  });

  socket.on(
    'terminal:approval_resolved',
    (payload: { sessionId: string; approvalId: string }) => {
      const list = (state.pendingApprovals.get(payload.sessionId) ?? []).filter(
        (item) => item.id !== payload.approvalId,
      );
      state.pendingApprovals.set(payload.sessionId, list);
      if (payload.sessionId === state.activeSessionId) {
        renderToolbarAndBanners();
      }
    },
  );

  socket.on('terminal:error', (err: { message: string }) => {
    state.errorBanner = err.message;
    renderToolbarAndBanners();
  });

  socket.on('screenshot:captured', (preview: ScreenshotPreview) => {
    state.screenshots.set(preview.sessionId, preview);
    if (preview.sessionId === state.activeSessionId) {
      renderScreenshotPanel();
    }
  });

  renderAppShell();
  await refreshInitialData().catch(() => undefined);
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
