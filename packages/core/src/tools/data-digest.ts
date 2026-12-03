const known = /^\.(?:csv|tsv|jsonl|ndjson)$/;
const json = /^\.(?:jsonl|ndjson)$/;
const comment = /^\s*(?:#|%|\/\/)/;
const missing = /^(?:nan|null)?$/i;
const compact = (v: number) => Number(v.toPrecision(6));
const label = (s: string) => s.replace(/[\r\n\t]/g, ' ').slice(0, 60);
const scanLimit = 25_000;

function separator(line: string, ext: string): string {
  return ext === '.tsv' || line.includes('\t') ? '\t' : line.includes(',') ? ',' : line.includes(';') ? ';' : ext === '.csv' ? ',' : ' ';
}

function fields(line: string, sep: string): string[] {
  if (sep === ' ') return line.trim().split(/\s+/);
  if (!line.includes('"')) return line.split(sep);
  const out: string[] = [];
  let field = '', quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') { field += ch; i++; }
      else quoted = !quoted;
    } else if (!quoted && ch === sep) { out.push(field); field = ''; }
    else field += ch;
  }
  return [...out, field];
}

function leading(lines: string[], limit: number): number {
  let i = 0;
  while (i < Math.min(lines.length, limit) && comment.test(lines[i])) i++;
  return i;
}

function numericShape(lines: string[], ext: string): { sep: string; k: number } | null {
  if (!['', '.txt', '.dat'].includes(ext) || lines.length < 160) return null;
  const start = leading(lines, 30), counts = new Map<string, number>();
  for (let i = 0; i < 32; i++) {
    const line = lines[start + Math.floor(i * (lines.length - start - 1) / 31)];
    const sep = separator(line, ext), row = fields(line, sep);
    if (row.length < 2 || row.length > 32 || !row.every(s => s.trim() && (missing.test(s.trim()) || Number.isFinite(Number(s))))) continue;
    const key = sep + row.length, n = (counts.get(key) ?? 0) + 1;
    if (n >= 28) return { sep, k: row.length };
    counts.set(key, n);
  }
  return null;
}

export function isStructuredDataFile(lines: string[], ext: string): boolean {
  return known.test(ext) || !!numericShape(lines, ext);
}

export function buildDataDigest(lines: string[], ext: string): string | null {
  const shape = known.test(ext) ? null : numericShape(lines, ext);
  if (!lines.length || !known.test(ext) && !shape) return null;
  const comments = json.test(ext) ? 0 : leading(lines, scanLimit);
  if (comments === lines.length || comments === scanLimit) return null;
  let start = comments;
  const sample = (fn: (line: string, index: number) => void) => {
    // Sample contiguous windows so a reported local peak always has two real neighbors.
    const n = lines.length - start, count = Math.min(n, scanLimit - comments, json.test(ext) ? 1024 : 8192);
    const window = Math.min(16, count), blocks = Math.ceil(count / window);
    for (let i = 0; i < count; i++) {
      const block = Math.floor(i / window);
      const at = start + (count === n ? i : block * window + Math.floor(block * (n - count) / Math.max(1, blocks - 1)) + i % window);
      fn(lines[at], at);
    }
    return n > count ? ` (statistics sampled from ${count} rows)` : '';
  };
  if (json.test(ext)) {
    const keys = new Map<string, { n: number; types: Set<string>; min: number; max: number }>();
    let malformed = 0;
    const sampling = sample(line => {
      let row: unknown;
      try { row = JSON.parse(line); } catch { malformed++; return; }
      if (!row || typeof row !== 'object' || Array.isArray(row)) { malformed++; return; }
      for (const [key, v] of Object.entries(row)) {
        let k = keys.get(key);
        if (!k) keys.set(key, k = { n: 0, types: new Set(), min: Infinity, max: -Infinity });
        k.n++;
        k.types.add(v === null ? 'null' : Array.isArray(v) ? 'arr' : typeof v === 'number' ? 'num' : typeof v === 'string' ? 'str' : typeof v === 'boolean' ? 'bool' : 'obj');
        if (typeof v === 'number') { k.min = Math.min(k.min, v); k.max = Math.max(k.max, v); }
      }
    });
    const schema = [...keys].sort((a, b) => b[1].n - a[1].n).slice(0, 10).map(([key, k]) => `${label(key)} (${k.n}): ${[...k.types].map(t => t === 'num' ? `num [${compact(k.min)}..${compact(k.max)}]` : t).join('|')}`);
    return `[Data profile: ${lines.length} rows${sampling}${malformed ? `; malformed ${malformed}` : ''}${schema.length ? '; ' + schema.join('; ') : ''}]`;
  }
  const sep = shape?.sep ?? separator(lines[start + 1] ?? lines[start], ext);
  const first = fields(lines[start], sep), second = fields(lines[start + 1] ?? '', sep);
  const header = first.length === second.length && first.every(s => s.trim() && !missing.test(s.trim()) && !Number.isFinite(+s));
  if (header) start++;
  const n = lines.length - start, k = shape?.k ?? first.length;
  const cols = Array.from({ length: Math.min(k, 8) }, () => ({ min: Infinity, max: -Infinity, blanks: 0, str: false, int: true, up: true, down: true, seen: 0, last: NaN, left: NaN, mid: NaN, midLine: -1, peaks: [] as [number, number][] }));
  const sampling = sample((line, at) => {
    const row = fields(line, sep);
    for (let j = 0; j < cols.length; j++) {
      const c = cols[j], s = row[j]?.trim() ?? '', v = s ? Number(s) : NaN;
      if (missing.test(s)) c.blanks++;
      else if (!Number.isFinite(v)) c.str = true;
      else {
        if (v < c.last) c.up = false;
        if (v > c.last) c.down = false;
        c.seen++; c.last = v; c.int &&= Number.isInteger(v);
        c.min = Math.min(c.min, v); c.max = Math.max(c.max, v);
        if (at === c.midLine + 1 && c.mid > c.left && c.mid >= v) c.peaks.push([c.midLine + 1, c.mid]);
      }
      c.left = at === c.midLine + 1 ? c.mid : NaN; c.mid = v; c.midLine = at;
    }
  });
  const schema = cols.map((c, j) => {
    const num = !c.str && c.seen > 0;
    let desc = `${header ? label(first[j]) : `col ${j + 1}`}: ${num ? `${c.int ? 'int' : 'float'} [${compact(c.min)}..${compact(c.max)}]` : 'str'}`;
    if (c.blanks) desc += `, blank/NaN ${c.blanks}`;
    if (num && c.seen >= 20 && (c.up || c.down)) desc += `, monotonic ${c.up ? '↑' : '↓'}`;
    else if (num && c.peaks.length) {
      const picked: [number, number][] = [], gap = Math.max(3, Math.floor(n / 25));
      while (picked.length < 3) {
        let best: [number, number] | undefined;
        for (const p of c.peaks) if ((!best || p[1] > best[1]) && picked.every(q => Math.abs(q[0] - p[0]) >= gap)) best = p;
        if (!best) break;
        picked.push(best);
      }
      desc += `, peaks @ line ${picked.map(([l, v]) => `${l}=${compact(v)}`).join(', ')}`;
    }
    return desc;
  });
  return `[Data profile: ${n} rows, ${k} columns${comments ? `, ${comments} comment lines` : ''}${sampling}; ${schema.join('; ')}]`;
}
