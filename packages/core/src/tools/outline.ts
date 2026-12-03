/**
 * A file's outline: the lines that define things (functions, classes, types, methods, headings), with
 * their numbers. Pattern-based and language-aware enough to map a large file in a few hundred tokens, so
 * the next read can take just the range that matters.
 */

const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'function', 'else', 'do', 'try', 'with', 'await', 'new', 'typeof', 'super', 'this']);

type Rule = RegExp | ((line: string) => boolean);

const JS: Rule[] = [
  /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|class|interface|type|enum|namespace|module)\s+[A-Za-z_$]/,
  /^(?:export\s+)?(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>/,
  /^(?:export\s+)(?:const|let|var)\s+[A-Za-z_$]/,
  // Methods in a class body: an indented name, its parameters and a body or a type.
  (l) => {
    const m = /^\s{2,4}(?:(?:public|private|protected|static|readonly|override|abstract|async|get|set)\s+)*\*?([A-Za-z_$#][\w$]*)\s*(?:<[^>]*>)?\([^)]*\)?\s*(?::[^{;]+)?(?:\{\s*\}?)?\s*$/.exec(l);
    return !!m && !KEYWORDS.has(m[1]);
  },
];

const RULES: Record<string, Rule[]> = {
  js: JS,
  py: [/^\s*(?:async\s+)?def\s+\w+/, /^\s*class\s+\w+/],
  go: [/^func\s+/, /^type\s+\w+/, /^(?:var|const)\s+[A-Za-z_]\w*/],
  rs: [/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:fn|struct|enum|trait|impl|mod|type|const|static|macro_rules!)\s*[\w<]/],
  java: [
    /^\s*(?:(?:public|private|protected|internal|static|final|abstract|sealed|override|virtual|async|partial|open|data)\s+)*(?:class|interface|enum|record|struct|object|fun)\s+\w+/,
    (l) => {
      const m = /^\s+(?:(?:public|private|protected|internal|static|final|abstract|override|virtual|async|synchronized)\s+)+[\w<>[\],.?\s]+?\s+(\w+)\s*\([^;]*$/.exec(l);
      return !!m && !KEYWORDS.has(m[1]);
    },
  ],
  rb: [/^\s*(?:class|module|def)\s+/],
  php: [/^\s*(?:(?:public|private|protected|static|abstract|final)\s+)*(?:function|class|interface|trait|enum)\s+\w+/],
  c: [/^(?:[A-Za-z_][\w\s*&<>:,]*?)\b([A-Za-z_]\w*)\s*\([^;]*\)\s*\{?\s*$/, /^\s*(?:typedef\s+)?(?:struct|class|enum|union|namespace)\s+\w+/],
  md: [/^#{1,6}\s+\S/],
  css: [/^[^\s@][^{]*\{\s*$/, /^@media\b/],
};

const BY_EXT: Record<string, string> = {
  js: 'js', jsx: 'js', mjs: 'js', cjs: 'js', ts: 'js', tsx: 'js', mts: 'js', cts: 'js', vue: 'js', svelte: 'js',
  py: 'py', pyi: 'py',
  go: 'go',
  rs: 'rs',
  java: 'java', kt: 'java', kts: 'java', cs: 'java', scala: 'java', swift: 'java', dart: 'java',
  rb: 'rb',
  php: 'php',
  c: 'c', h: 'c', cc: 'c', cpp: 'c', cxx: 'c', hpp: 'c', hh: 'c', m: 'c', mm: 'c',
  md: 'md', mdx: 'md',
  css: 'css', scss: 'css', less: 'css',
};

const MAX_ENTRIES = 300;

/** The 0-based numbers of a file's lines that start a definition, or null when its language has no rules. */
export function definitionLines(text: string, ext: string): number[] | null {
  const rules = RULES[BY_EXT[ext.replace(/^\./, '').toLowerCase()] ?? ''];
  if (!rules) return null;
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const out: number[] = [];
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) inFence = !inFence;
    if (inFence || !line.trim() || /^\s*(?:\/\/|\/\*|\*)/.test(line)) continue;
    if (rules.some((r) => (typeof r === 'function' ? r(line) : r.test(line)))) out.push(i);
  }
  return out;
}

/** The outline of a file's text, or null when its language has no rules. */
export function outline(text: string, ext: string): string | null {
  const rules = RULES[BY_EXT[ext.replace(/^\./, '').toLowerCase()] ?? ''];
  if (!rules) return null;
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  let inFence = false;
  for (let i = 0; i < lines.length && out.length < MAX_ENTRIES; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) inFence = !inFence;
    if (inFence || !line.trim() || /^\s*(?:\/\/|\/\*|\*)/.test(line)) continue;
    if (!rules.some((r) => (typeof r === 'function' ? r(line) : r.test(line)))) continue;
    const shown = line.replace(/\s*\{\s*$/, '').replace(/\t/g, '  ').trimEnd();
    out.push(`${String(i + 1).padStart(6)}  ${shown.length > 140 ? `${shown.slice(0, 140)}…` : shown}`);
  }
  if (out.length >= MAX_ENTRIES) out.push(`        … more definitions; read a range to see the rest`);
  return out.join('\n');
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function countBracesOutsideStrings(line: string): { open: number; close: number } {
  let open = 0;
  let close = 0;
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && line[i + 1] === '/') break;
    if (ch === '#') break;
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{') open++;
    else if (ch === '}') close++;
  }
  return { open, close };
}

function leadingIndent(line: string): number {
  let width = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === ' ') width++;
    else if (line[i] === '\t') width += 2;
    else break;
  }
  return width;
}

/**
 * Resolves `symbol` (e.g. `dayBounds` or `DayStore.save`) in `text` to a 1-based inclusive `[start, end]` line span
 * including preceding doc comments/decorators and the definition body (up to 120 lines), or falls back to the first
 * identifier occurrence when no declaration rule matches.
 */
export function findSymbolRange(
  text: string,
  ext: string,
  symbol: string,
): { start: number; end: number; exact: boolean } | null {
  const parts = symbol.split(/(?:::|[.:#])+/).filter(Boolean);
  const leaf = parts[parts.length - 1]?.trim();
  if (!leaf) return null;
  const container = parts.length > 1 ? parts[parts.length - 2]?.trim() : undefined;
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  const total = lines.length;
  if (!total) return null;

  const lang = BY_EXT[ext.replace(/^\./, '').toLowerCase()] ?? '';
  const defs = definitionLines(text, ext) ?? [];
  const leafWord = new RegExp(`(?:^|[^\\w$])${escapeRe(leaf)}(?:$|[^\\w$])`);
  const containerWord = container ? new RegExp(`(?:^|[^\\w$])${escapeRe(container)}(?:$|[^\\w$])`) : null;
  const genericDecl = new RegExp(
    `^\\s*(?:export\\s+|declare\\s+|pub(?:\\([^)]*\\))?\\s+|public\\s+|private\\s+|protected\\s+|static\\s+|async\\s+|default\\s+|abstract\\s+)*(?:function\\*?|def|fn|func|class|interface|type|struct|enum|trait|const|let|var)\\b[^=:;(]*?(?:^|[^\\w$])${escapeRe(leaf)}(?:$|[^\\w$])`,
  );
  const methodDecl = new RegExp(
    `^\\s+(?:(?:public|private|protected|internal|static|final|readonly|override|virtual|abstract|async|synchronized|get|set)\\s+)*\\*?${escapeRe(leaf)}\\s*(?:<[^>]*>)?\\(`,
  );

  let containerIdx = -1;
  if (containerWord) {
    containerIdx =
      defs.find((idx) => genericDecl.test(lines[idx]) && containerWord.test(lines[idx])) ??
      defs.find((idx) => containerWord.test(lines[idx])) ??
      lines.findIndex((l) => containerWord.test(l));
  }

  let defIdx = -1;
  const primaryDefs = defs.filter((idx) => genericDecl.test(lines[idx]) || methodDecl.test(lines[idx]));
  const candidates = primaryDefs.length ? primaryDefs : defs.filter((idx) => leafWord.test(lines[idx]));
  if (candidates.length) {
    defIdx = containerIdx >= 0 ? (candidates.find((idx) => idx > containerIdx) ?? candidates[0]) : candidates[0];
  } else {
    for (let i = Math.max(0, containerIdx); i < total; i++) {
      if (genericDecl.test(lines[i])) {
        defIdx = i;
        break;
      }
    }
  }

  if (defIdx < 0) {
    const occ = lines.findIndex((l, idx) => idx >= Math.max(0, containerIdx) && leafWord.test(l));
    if (occ < 0) return null;
    return { start: Math.max(1, occ - 3), end: Math.min(total, occ + 25), exact: false };
  }

  // Include up to 5 immediately preceding doc-comment / decorator / attribute lines.
  let startIdx = defIdx;
  while (startIdx > 0 && defIdx - startIdx < 6) {
    const prev = lines[startIdx - 1].trim();
    if (/^(?:\/\/|\/\*|\*|\*\/|#(?!!)|@[\w.]+|#\[)/.test(prev)) startIdx--;
    else break;
  }

  const maxSpan = 120;
  const baseIndent = leadingIndent(lines[defIdx]);
  let endIdx = defIdx;

  if (lang === 'md') {
    const level = (/^(#{1,6})\s/.exec(lines[defIdx])?.[1] ?? '#').length;
    for (let i = defIdx + 1; i < Math.min(total, defIdx + maxSpan); i++) {
      const m = /^(#{1,6})\s/.exec(lines[i]);
      if (m && m[1].length <= level) break;
      endIdx = i;
    }
  } else if (lang === 'py' || lang === 'rb') {
    for (let i = defIdx + 1; i < Math.min(total, defIdx + maxSpan); i++) {
      const raw = lines[i];
      const trimmed = raw.trim();
      if (!trimmed) continue;
      if (/^(?:#|@)/.test(trimmed) && leadingIndent(raw) <= baseIndent && i > defIdx + 1) break;
      if (leadingIndent(raw) <= baseIndent && !/^(?:elif|else|except|finally|rescue|ensure|end)\b/.test(trimmed)) break;
      endIdx = i;
      if (lang === 'rb' && leadingIndent(raw) === baseIndent && /^end\b/.test(trimmed)) break;
    }
  } else {
    let depth = 0;
    let opened = false;
    for (let i = defIdx; i < Math.min(total, defIdx + maxSpan); i++) {
      const { open, close } = countBracesOutsideStrings(lines[i]);
      if (open > 0) opened = true;
      depth += open - close;
      endIdx = i;
      if (opened && depth <= 0) break;
      if (!opened && i >= defIdx && /;\s*$/.test(lines[i].trim())) break;
      if (!opened && i > defIdx + 6 && defs.includes(i)) {
        endIdx = i - 1;
        break;
      }
    }
  }

  return {
    start: startIdx + 1,
    end: Math.min(total, Math.max(defIdx + 1, endIdx + 1)),
    exact: true,
  };
}
