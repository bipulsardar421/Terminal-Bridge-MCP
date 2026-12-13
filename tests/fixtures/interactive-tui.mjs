// Real interactive ANSI TUI fixture for testing PTY keyboard navigation and xterm.js screenshots.
const items = [
  '1. Inspect System Diagnostics',
  '2. Configure Network Bridge',
  '3. Launch Telemetry Monitor',
  '4. Exit Menu',
];

let selectedIndex = 0;
let statusMessage = 'Use UP/DOWN arrows and press ENTER';

function render() {
  const out = [];
  out.push('\x1b[?1049h\x1b[?25l\x1b[2J\x1b[H');
  out.push('\x1b[1;36m+--------------------------------------------------+\x1b[0m\r\n');
  out.push('\x1b[1;36m|\x1b[1;37m     TERMINALBRIDGE INTERACTIVE TUI TEST APP      \x1b[1;36m|\x1b[0m\r\n');
  out.push('\x1b[1;36m+--------------------------------------------------+\x1b[0m\r\n');
  out.push('\r\n');

  items.forEach((label, idx) => {
    if (idx === selectedIndex) {
      out.push(`  \x1b[44;97;1m > ${label.padEnd(44, ' ')} \x1b[0m\r\n`);
    } else {
      out.push(`  \x1b[37m   ${label.padEnd(44, ' ')} \x1b[0m\r\n`);
    }
  });

  out.push('\r\n');
  out.push(`  \x1b[33mStatus:\x1b[0m \x1b[32m${statusMessage}\x1b[0m\r\n`);
  out.push('  \x1b[90mPress q or Ctrl+C to quit\x1b[0m\r\n');
  process.stdout.write(out.join(''));
}

if (process.stdin.isTTY) {
  process.stdin.setRawMode(true);
}
process.stdin.resume();
process.stdin.setEncoding('utf8');

render();

process.stdin.on('data', (chunk) => {
  if (chunk === '\x03' || chunk === 'q' || chunk === 'Q') {
    process.stdout.write('\x1b[?25h\x1b[?1049lTUI_EXITED_CLEANLY\r\n');
    process.exit(0);
  }
  if (chunk === '\x1b[A') {
    selectedIndex = (selectedIndex - 1 + items.length) % items.length;
    statusMessage = `Focused item ${selectedIndex + 1}`;
    render();
    return;
  }
  if (chunk === '\x1b[B') {
    selectedIndex = (selectedIndex + 1) % items.length;
    statusMessage = `Focused item ${selectedIndex + 1}`;
    render();
    return;
  }
  if (chunk === '\r' || chunk === '\n') {
    statusMessage = `ACTIVATED: ${items[selectedIndex]}`;
    render();
  }
});
