# TerminalBridge MCP

**TerminalBridge MCP** is a standalone Node.js + TypeScript application for Windows 10 and Windows 11 that lets AI coding agents operate real, persistent Windows terminal sessions (PowerShell, PowerShell 7, CMD, and WSL) via the Model Context Protocol (MCP) — including capturing real PNG screenshots of the browser-rendered `xterm.js` terminal UI through Playwright.

## Features

- **Real Windows PTY Engine (`node-pty` / ConPTY)**: Spawns persistent `powershell.exe`, `pwsh.exe`, `cmd.exe`, and `wsl.exe` sessions with configurable dimensions, working directories, environment overrides, bounded ring buffers, and clean exit tracking.
- **Shared Persistent Sessions**: The browser dashboard (`xterm.js` + `Socket.IO`) and MCP tools control the **exact same PTY sessions** in real time.
- **Playwright PNG Screenshot Capture**: Captures actual rendered terminal visuals (colors, cursor, layout, ANSI styling, TUI menus, progress bars) from a headless Playwright browser rendering the real `xterm.js` frontend and returns them as MCP `image/png` content blocks.
- **Dual MCP Transports**:
  - **STDIO Transport** (`dist/mcp/stdio.js`) for local coding agents (logs strictly to `stderr`/file so `stdout` stays clean for MCP JSON-RPC).
  - **Streamable HTTP Transport** (`/mcp`) open for all clients with stateful `mcp-session-id` session tracking.
- **Open Access & Controls**:
  - Open HTTP `/mcp`, `/api/*`, and Socket.IO endpoints with open CORS (no Bearer token required)
  - Cryptographically random session IDs (`tb_...`)
  - Optional `ALLOWED_CWD_ROOTS` directory jail and `ALLOWED_SHELLS` policy
  - Optional `REQUIRE_PRIVILEGED_APPROVAL` interactive user approval gate for destructive/privileged commands

---

## Architecture

```text
terminalbridge-mcp/
├── src/
│   ├── index.ts                 # HTTP + Socket.IO + Streamable HTTP MCP entrypoint
│   ├── app.ts                   # Express app, Socket.IO wiring, static UI serving
│   ├── config/index.ts          # Zod-validated runtime configuration & defaults
│   ├── terminal/                # node-pty engine, buffer, shell resolver, key mapper
│   ├── screenshot/              # Playwright browser & xterm.js PNG capture manager
│   ├── sockets/                 # Bidirectional Socket.IO terminal room streaming
│   ├── routes/                  # /health and authenticated /api/* routes
│   ├── mcp/
│   │   ├── stdio.ts             # Standalone STDIO MCP entrypoint (dist/mcp/stdio.js)
│   │   ├── mcp-server.ts        # McpServer factory registering all 12 MCP tools
│   │   ├── stdio-transport.ts   # STDIO transport initialization
│   │   ├── http-transport.ts    # Streamable HTTP MCP transport initialization
│   │   ├── backend.ts           # In-process & remote HTTP backend adapter
│   │   └── tools/               # terminal_create, list, write, send_key, keyboard,
│   │                            # mouse, read, screenshot, resize, clear, status, close
│   └── utils/                   # Auth middleware, structured errors, Pino stderr/file logger
├── frontend/                    # Vite + TypeScript + @xterm/xterm dark dashboard & renderer mode
├── tests/                       # Vitest integration tests (PTY, MCP, Playwright screenshots)
└── screenshots/                 # Captured PNG outputs
```

---

## Prerequisites

- **OS**: Windows 10 (build 18309+ for ConPTY) or Windows 11
- **Node.js**: v20+ (verified on Node v25.2.1)
- **Browser for Playwright Screenshots**: Microsoft Edge (preinstalled on Windows 10/11), Google Chrome, or Playwright Chromium (`npx playwright install chromium`)

---

## Installation & Build

```powershell
# 1. Install dependencies
npm install

# 2. (Optional) Install Playwright's bundled Chromium if you do not want to use system Edge/Chrome
npx playwright install chromium

# 3. Copy environment configuration
Copy-Item .env.example .env

# 4. Build both backend TypeScript and frontend Vite bundle
npm run build
```

---

## Running TerminalBridge MCP

### Production Server (Web Dashboard + Streamable HTTP MCP)

```powershell
npm start
```

By default this binds to `http://127.0.0.1:3100` (set `HOST=0.0.0.0` in `.env` if you want remote access) and exposes:
- **Web Dashboard**: `http://127.0.0.1:3100`
- **Health Check**: `http://127.0.0.1:3100/health`
- **Streamable HTTP MCP Endpoint**: `http://127.0.0.1:3100/mcp` (open access, no authorization required)

### Development Mode

```powershell
# Terminal 1: Backend with hot reload
npm run dev

# Terminal 2 (optional, for frontend UI HMR on port 5173):
npm run dev:frontend
```

---

## MCP Client Configuration

### 1. STDIO Transport (Local Coding Agents)

Build the project first (`npm run build`), then point your MCP client to `dist/mcp/stdio.js`:

```json
{
  "mcpServers": {
    "terminalbridge": {
      "command": "node",
      "args": [
        "<path-to-repo>/Terminal-Bridge-MCP/dist/mcp/stdio.js"
      ],
      "env": {
        "DEFAULT_SHELL": "powershell",
        "LOG_LEVEL": "info"
      }
    }
  }
}
```

> **Note**: When `dist/mcp/stdio.js` starts, it automatically starts an embedded local web + Playwright server (or attaches to an already-running TerminalBridge instance when `TERMINALBRIDGE_URL` and `TERMINALBRIDGE_AUTH_TOKEN` match), so a human user can also open the web dashboard in a browser and watch/interact with the exact same terminal session.

### 2. Streamable HTTP Transport

Start the server (`npm start`):

```json
{
  "mcpServers": {
    "terminalbridge-http": {
      "type": "http",
      "url": "http://127.0.0.1:3100/mcp"
    }
  }
}
```

---

## MCP Tools Reference

| Tool | Description |
|---|---|
| `terminal_create` | Spawn a persistent `powershell`, `pwsh`, `cmd`, or `wsl` PTY session (`cwd`, `cols`, `rows`, `env`, `idempotencyKey`). |
| `terminal_list` | List all terminal sessions with shell, PID, CWD, dimensions, timestamps, and status. |
| `terminal_write` | Write text or commands to a session; appends Enter only when `appendNewline: true`. |
| `terminal_send_key` | Send special keys (`ENTER`, `ESCAPE`, `TAB`, `SHIFT_TAB`, `BACKSPACE`, `INSERT`, arrows, `HOME`, `END`, `PAGE_UP`, `PAGE_DOWN`, `F1`-`F12`, `CTRL_C`, `CTRL_D`, `CTRL_Z`, `CTRL_L`, `CTRL_A`, `CTRL_E`, `DELETE`, `SPACE`, optional `modifiers`) or `rawSequence`. |
| `terminal_keyboard` | Virtual terminal-scoped keyboard controller: `press` any key/char with `ctrl`/`alt`/`shift` modifiers, run `shortcut` combos (`"Ctrl+C"`, `"Alt+Enter"`, `"Shift+Tab"`), `type` text with optional cadence/Enter/bracketed-paste, or execute multi-step `sequence` macros. |
| `terminal_mouse` | Virtual terminal-scoped mouse controller (`click`, `double_click`, `triple_click`, `right_click`, `middle_click`, `down`, `up`, `move`, `drag`, `scroll`) using 1-based `(col, row)` or screenshot pixel `(x, y)` coordinates. Sends VT mouse sequences (SGR/X10/UTF8/URXVT) to mouse-aware TUIs, or scrolls/selects in `xterm.js` when mouse tracking is inactive. |
| `terminal_read` | Read recent bounded terminal output (`lines`, `since` cursor, `includeAnsi`). |
| `terminal_screenshot` | Capture a live PNG screenshot of the browser-rendered `xterm.js` terminal via Playwright and return it as MCP `image/png` content with cell `grid` coordinates. |
| `terminal_resize` | Resize both the backend PTY and all connected `xterm.js` renderers. |
| `terminal_clear` | Clear the terminal display and ConPTY internal buffer. |
| `terminal_status` | Inspect process status, PID, shell, dimensions, tracked VT modes (`mouseTracking`, `mouseEncoding`, `alternateScreen`, `applicationCursorKeys`), last activity, exit code, and browser/Playwright renderer status. |
| `terminal_close` | Terminate a session's PTY process and clean up buffers and Playwright pages. |

---

## Testing

```powershell
# Run full automated test suite (PTY engine, MCP tools/schemas/transports, Playwright screenshots, interactive TUI)
npm test
```

---

## Troubleshooting

- **`pwsh.exe` unavailable**: Install PowerShell 7 (`winget install Microsoft.PowerShell`) or use `powershell` (Windows PowerShell 5.1, built into Windows 10/11).
- **Playwright browser error**: TerminalBridge checks for Playwright's bundled Chromium first, then falls back automatically to `msedge` or `chrome`. You can explicitly set `PLAYWRIGHT_CHANNEL=msedge` or run `npx playwright install chromium`.
- **WSL not starting**: Ensure WSL is initialized (`wsl.exe --status`) and a Linux distribution is installed.
- **STDIO MCP JSON parse errors**: Never configure `LOG_FILE` or custom scripts to write to `stdout`. TerminalBridge directs all Pino logs strictly to `stderr` and `./logs/terminalbridge.log`.

## If you liked the project, please give support:
- https://lnkd.in/p/dsFbvA4g
