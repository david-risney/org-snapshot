const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const wide = /[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}\p{Emoji_Presentation}\uFE0F\u20E3\uFF01-\uFF60]/u;
const cellWidth = (value) => /^\p{Mark}+$/u.test(value) ? 0 : wide.test(value) ? 2 : 1;
const width = (value) => {
  let length = 0;
  for (const { segment } of segmenter.segment(value)) length += cellWidth(segment);
  return length;
};

function wrap(value, limit, hangingIndent = 0) {
  const lines = [];
  let line = '';
  let used = 0;
  const nextLine = () => {
    lines.push(line);
    line = ' '.repeat(hangingIndent);
    used = hangingIndent;
  };
  for (const word of value.trim().split(/\s+/u)) {
    const size = width(word);
    if (line.trimStart() && used + 1 + size > limit) {
      nextLine();
    } else if (line.trimStart()) {
      line += ' ';
      used++;
    }
    for (const { segment } of segmenter.segment(word)) {
      const cells = cellWidth(segment);
      if (used + cells > limit) {
        nextLine();
      }
      line += segment;
      used += cells;
    }
  }
  return [...lines, line];
}

const reset = '\x1b[0m';
const fg = (rgb) => `\x1b[38;2;${rgb}m`;
const bg = (rgb) => `\x1b[48;2;${rgb}m`;
const stripes = ['24;33;58', '33;45;74'];
const contentWidth = (columns) => Math.min(160, Math.max(24, columns || 100)) - 4;
const pad = (line, size) => line + ' '.repeat(size - width(line));

export function renderAnsiTable(title, rows, columns, { paint = [], hangingIndent = 0 } = {}) {
  const size = contentWidth(columns);
  const gap = '  ';
  const twoColumns = rows[0]?.length === 2;
  const nameWidth = twoColumns
    ? Math.min(Math.max(...rows.map(([name]) => width(name))), Math.floor(size * 0.45))
    : size;
  const sizes = twoColumns ? [nameWidth, size - nameWidth - gap.length] : [size];
  const frame = bg('15;20;37') + fg('61;239;214');
  const text = fg('237;243;255');
  const titleStyle = `${fg('223;166;255')}\x1b[1m`;
  const renderCells = (cells, background) => {
    const wrapped = cells.map((cell, index) => wrap(cell, sizes[index], hangingIndent));
    return Array.from({ length: Math.max(...wrapped.map((lines) => lines.length)) }, (_, line) => {
      const content = wrapped.map((lines, index) => {
        const value = pad(lines[line] ?? '', sizes[index]);
        return text + (paint[index]?.(value, text) ?? value);
      }).join(gap);
      return `${frame}\u2502${reset}${background} ${content} ${reset}${frame}\u2502${reset}`;
    });
  };
  const [borderTitle, ...titleOverflow] = wrap(title, size - 1);
  return [
    `${frame}\u256d\u2500 ${titleStyle}${borderTitle}${reset}${frame} ${'\u2500'.repeat(size - 1 - width(borderTitle))}\u256e${reset}`,
    ...titleOverflow.map((line) =>
      `${frame}\u2502 ${titleStyle}${pad(line, size)}${reset}${frame} \u2502${reset}`),
    ...rows.flatMap((cells, index) => renderCells(cells, bg(stripes[index % stripes.length]))),
    `${frame}\u2570${'\u2500'.repeat(size + 2)}\u256f${reset}`,
  ].join('\n');
}

export function renderTerminalReport(metadata, sections, format, columns) {
  const panels = [['Org change report', metadata], ...sections.filter(([, rows]) => rows.length)
    .map(([title, rows]) => [`${title} (${rows.length})`, rows])];
  if (panels.length === 1) panels.push(['Changes', ['No changes detected.']]);
  return renderTerminalPanels(panels, format, columns);
}

export function renderTerminalPanels(panels, format, columns) {
  if (format === 'ansi') {
    return panels.map(([title, rows]) => renderAnsiTable(title, rows.map((value) => [value]), columns))
      .join('\n\n') + '\n';
  }
  const size = contentWidth(columns);
  const lines = [];
  for (const [title, rows] of panels) {
    const rule = `+${'-'.repeat(size + 2)}+`;
    const row = (line) => `| ${pad(line, size)} |`;
    lines.push(rule, ...wrap(title, size).map(row), rule,
      ...rows.flatMap((value) => wrap(value, size).map(row)), rule, '');
  }
  return lines.join('\n');
}
