import { renderAnsiTable } from './terminal-report.js';

const cyan = '\x1b[38;2;61;239;214m';
const lavender = '\x1b[38;2;223;166;255m';
const dim = '\x1b[38;2;115;130;154m';
const spinnerFrames = '\u280b\u2819\u2839\u2838\u283c\u2834\u2826\u2827\u2807\u280f';
const paintBar = (line, normal) => line.replace(/\u2588+|\u2591+/g,
  (bar) => `${bar[0] === '\u2588' ? cyan : dim}${bar}${normal}`);

export function startCollectProgress(stream) {
  let status = 'Resolving tenant';
  let stats = { queuedReads: 0, peakQueuedReads: 0, discoveredUsers: 0 };
  let drawnLines = 0;
  let tick = 0;
  const clearFrame = () => drawnLines ? '\r\x1b[2K' + '\x1b[1A\r\x1b[2K'.repeat(drawnLines - 1) : '';

  function draw() {
    const columns = Math.min(160, (stream.columns || 80) - 1);
    if (columns < 24) {
      if (drawnLines) stream.write(clearFrame());
      drawnLines = 0;
      return;
    }
    const names = columns < 50 ? ['Status', 'Queue', 'People'] : ['Status', 'Queue size', 'People found'];
    const available = columns - Math.max(...names.map((name) => name.length)) - 6;
    const queued = `${stats.queuedReads}/${stats.peakQueuedReads}`;
    const barWidth = Math.min(30, Math.max(1, available - queued.length - 1));
    const bar = (count, total) => {
      const fill = total ? Math.round(barWidth * count / total) : 0;
      return '\u2588'.repeat(fill) + '\u2591'.repeat(barWidth - fill);
    };
    const spinner = spinnerFrames[tick];
    tick = (tick + 1) % spinnerFrames.length;
    const row = (barText, text, detail) => {
      const value = `${barText} ${text}`;
      return detail && value.length + detail.length + 3 <= available ? `${value} | ${detail}` : value;
    };
    const frame = renderAnsiTable('Collection progress', [
      [names[0], status],
      [names[1], row(bar(stats.queuedReads, stats.peakQueuedReads), queued, 'current / peak')],
      [names[2], `${spinner} ${stats.discoveredUsers}`],
    ], columns, { paint: [(name) => lavender + name, paintBar] });
    stream.write(clearFrame() + frame);
    drawnLines = frame.split('\n').length;
  }
  draw();
  const timer = setInterval(draw, 100);
  return {
    update(next) {
      stats = next;
    },
    setStatus(next) {
      if (status === next) return;
      status = next;
      draw();
    },
    close() {
      clearInterval(timer);
      if (drawnLines) stream.write(clearFrame());
    },
  };
}
