// Lists come in as CSV, and the record of what was done goes out as CSV.
export function readCsv(text: string): { columns: string[]; rows: string[][] } {
  const rows: string[][] = [];
  let row: string[] = [], cell = '', quoted = false;
  const input = text.replace(/^\ufeff/, '').replace(/\r\n?/g, '\n'), first = input.split('\n')[0] ?? '';
  const mark = [',', ';', '\t'].sort((a, b) => first.split(b).length - first.split(a).length)[0]!;
  for (let i = 0; i < input.length; i++) {
    const c = input[i]!;
    if (quoted) { if (c !== '"') cell += c; else if (input[i + 1] === '"') { cell += '"'; i++; } else quoted = false; }
    else if (c === '"' && cell === '') quoted = true;
    else if (c === mark) { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (quoted) throw new Error('A quotation mark is never closed.');
  if (cell || row.length) { row.push(cell); rows.push(row); }
  const [head, ...rest] = rows.map(r => r.map(c => c.trim())).filter(r => r.some(c => c));
  if (!head || head.length < 2) throw new Error('The first line needs the names of at least two columns.');
  if (new Set(head).size !== head.length || head.some(h => !h)) throw new Error('Each column needs a name of its own.');
  const odd = rest.findIndex(r => r.length !== head.length);
  if (odd >= 0) throw new Error(`Row ${odd + 2} has ${rest[odd]!.length} cells, but there are ${head.length} columns.`);
  if (rest.length > 50_000) throw new Error('A list can have 50,000 rows.');
  return { columns: head, rows: rest };
}
/** A cell that starts like a formula would be run by a spreadsheet, so it gets a mark in front. */
export const writeCsv = (rows: (string | number | null)[][]): string => rows.map(r => r.map(c => {
  const text = String(c ?? ''), safe = typeof c === 'string' && /^[=+\-@\t]/.test(text) ? `'${text}` : text;
  return /[",\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}).join(',')).join('\r\n') + '\r\n';
