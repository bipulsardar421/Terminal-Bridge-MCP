// Interactive mouse + keyboard ANSI TUI fixture for testing SGR mouse events,
// pixel-to-cell click resolution, scroll, drag, DECCKM cursor mode, and keyboard shortcuts.
const buttons = [
  { id: 'BTN_A', label: 'Button A (Inspect)', row: 4, colStart: 3, colEnd: 28 },
  { id: 'BTN_B', label: 'Button B (Network)', row: 6, colStart: 3, colEnd: 28 },
  { id: 'BTN_C', label: 'Button C (Telemetry)', row: 8, colStart: 3, colEnd: 28 },
];

let activeBtn = 'NONE';
let scrollCount = 0;
let dragSummary = 'NONE';
let lastKey = 'NONE';
let dragStart = null;

function render() {
  const out = [];
  // Enable alt screen, DECCKM (?1h), all-motion mouse tracking (?1003h), SGR mouse (?1006h), hide cursor.
  out.push('\x1b[?1049h\x1b[?1h\x1b[?1003h\x1b[?1006h\x1b[?25l\x1b[2J\x1b[H');
  out.push('\x1b[1;36m+----------------------------------------------+\x1b[0m\r\n');
  out.push('\x1b[1;36m|\x1b[1;37m   TERMINALBRIDGE MOUSE + KEYBOARD TUI TEST   \x1b[1;36m|\x1b[0m\r\n');
  out.push('\x1b[1;36m+----------------------------------------------+\x1b[0m\r\n');

  for (const btn of buttons) {
    const isActive = activeBtn === btn.id;
    const style = isActive ? '\x1b[42;30;1m' : '\x1b[44;97m';
    const text = `  ${style} [ ${btn.label.padEnd(20, ' ')} ] \x1b[0m`;
    out.push(`\x1b[${btn.row};1H${text}`);
  }

  out.push(`\x1b[10;3H\x1b[33mACTIVE_BUTTON:\x1b[0m ${activeBtn}`);
  out.push(`\x1b[11;3H\x1b[33mSCROLL_COUNT:\x1b[0m ${scrollCount}`);
  out.push(`\x1b[12;3H\x1b[33mDRAG_EVENT:\x1b[0m ${dragSummary}`);
  out.push(`\x1b[13;3H\x1b[33mLAST_KEY:\x1b[0m ${lastKey}`);
  out.push('\x1b[15;3H\x1b[90mClick buttons, scroll, drag, or press q / Ctrl+C to quit\x1b[0m');
  process.stdout.write(out.join(''));
}

if (process.stdin.isTTY) {
  process.stdin.setRawMode(true);
}
process.stdin.resume();
process.stdin.setEncoding('utf8');

render();

const SGR_REGEX = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g;

process.stdin.on('data', (chunk) => {
  if (chunk === '\x03' || chunk === 'q' || chunk === 'Q') {
    process.stdout.write('\x1b[?1003l\x1b[?1006l\x1b[?1l\x1b[?25h\x1b[?1049lMOUSE_TUI_EXITED\r\n');
    process.exit(0);
  }

  let handled = false;
  let remaining = chunk;
  const matches = Array.from(chunk.matchAll(SGR_REGEX));
  if (matches.length > 0) {
    handled = true;
    for (const m of matches) {
      const cb = Number.parseInt(m[1], 10);
      const col = Number.parseInt(m[2], 10);
      const row = Number.parseInt(m[3], 10);
      const kind = m[4]; // 'M' press/motion, 'm' release
      const isMotion = (cb & 32) !== 0;
      const isWheel = (cb & 64) !== 0;

      if (isWheel) {
        scrollCount += cb === 64 ? 1 : -1;
      } else if (!isMotion && kind === 'M' && (cb & 3) === 0) {
        dragStart = { col, row };
        const hit = buttons.find((b) => b.row === row && col >= b.colStart && col <= b.colEnd);
        if (hit) {
          activeBtn = `${hit.id}@${col},${row}`;
        }
      } else if (isMotion && (cb & 3) === 0 && dragStart) {
        dragSummary = `MOVING:${dragStart.col},${dragStart.row}->${col},${row}`;
      } else if (!isMotion && kind === 'm' && dragStart) {
        if (dragStart.col !== col || dragStart.row !== row) {
          dragSummary = `DRAGGED:${dragStart.col},${dragStart.row}->${col},${row}`;
        }
        dragStart = null;
      }
    }
    remaining = chunk.replace(SGR_REGEX, '');
  }

  if (remaining) {
    handled = true;
    if (remaining === '\x1bOQ') lastKey = 'F2';
    else if (remaining === '\x1b[Z') lastKey = 'SHIFT_TAB';
    else if (remaining === '\x1bx') lastKey = 'ALT_X';
    else if (remaining === '\x1bOA') lastKey = 'APP_UP';
    else if (remaining === '\x1b[1;5C') lastKey = 'CTRL_RIGHT';
    else lastKey = `RAW:${JSON.stringify(remaining)}`;
  }

  if (handled) {
    render();
  }
});
