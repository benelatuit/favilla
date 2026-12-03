import path from 'node:path';
import { definitionLines } from './outline';

export const ROLE_IMPL = 0;
export const ROLE_TEST = 1;
export const ROLE_DOC = 2;
export const ROLE_META = 3;
export type FileRole = 0 | 1 | 2 | 3;

export const STOP = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'from', 'are', 'was', 'were', 'been', 'have', 'has', 'had',
  'not', 'but', 'you', 'your', 'our', 'can', 'will', 'would', 'should', 'could', 'when', 'where', 'what',
  'which', 'who', 'how', 'why', 'its', 'into', 'out', 'about', 'than', 'then', 'there', 'their', 'them',
  'they', 'these', 'those', 'all', 'any', 'each', 'some', 'such', 'only', 'also', 'more', 'most', 'other',
  'new', 'use', 'used', 'using', 'make', 'made', 'like', 'just', 'over', 'after', 'before', 'between',
  'return', 'const', 'let', 'var', 'func', 'function', 'class', 'import', 'export', 'default', 'true',
  'false', 'null', 'nil', 'none', 'undefined', 'void', 'public', 'private', 'protected', 'static', 'async',
  'await', 'self', 'super', 'struct', 'interface', 'type', 'enum', 'package', 'module', 'def', 'end',
  'elif', 'else', 'try', 'catch', 'finally', 'throw', 'raise', 'pass', 'break', 'continue', 'switch',
  'case', 'while', 'string', 'number', 'boolean', 'bool', 'int', 'float', 'byte', 'rune', 'error', 'err',
  'issue', 'bug', 'report', 'reports', 'fix', 'wrong', 'expected', 'actual', 'behavior', 'behaviour',
  'version', 'describe', 'steps', 'reproduce', 'please', 'thanks', 'thank', 'problem', 'working', 'does',
  'doesn', 'don', 'didn', 'isn', 'aren', 'won', 'cannot', 'able', 'find', 'check', 'need', 'want',
  'src',
]);

const PATH_CONTAINER_SEGMENTS = new Set(['src', 'lib', 'pkg', 'app', 'packages', 'internal']);

export function pathTerms(rel: string, maxTokens = 80): string[] {
  const clean = rel
    .replace(/\\/g, '/')
    .replace(/\.[^./]+$/, '')
    .split('/')
    .filter((seg) => seg && !PATH_CONTAINER_SEGMENTS.has(seg.toLowerCase()))
    .join('/');
  return clean ? codeTerms(clean, maxTokens) : [];
}

export const GENERIC_SYM = new Set([
  'main', 'init', 'test', 'tests', 'new', 'get', 'set', 'run', 'open', 'close', 'read', 'write', 'load',
  'save', 'parse', 'format', 'render', 'build', 'start', 'stop', 'reset', 'clear', 'clean', 'clone',
  'copy', 'equal', 'equals', 'string', 'strings', 'bytes', 'value', 'values', 'result', 'results',
  'error', 'errors', 'config', 'options', 'opts', 'args', 'props', 'state', 'context', 'data', 'item',
  'items', 'list', 'node', 'nodes', 'file', 'files', 'path', 'paths', 'text', 'line', 'lines', 'name',
  'names', 'type', 'types', 'index', 'count', 'size', 'length', 'empty', 'valid', 'check', 'handle',
  'handler', 'client', 'server', 'request', 'response', 'next', 'prev', 'first', 'last', 'push', 'pop',
  'add', 'remove', 'delete', 'update', 'create', 'make', 'from', 'into', 'with', 'default', 'helper',
]);

const META_PATH = /(?:^|\/)(?:\.github|\.gitlab|\.circleci|\.vscode|\.idea|\.changeset|_?examples?|samples?|demos?|benchmarks?|bench)\//i;
const META_FILE = /(?:^|\/)(?:CHANGELOG|CHANGES|HISTORY|NEWS|LICENSE|COPYING|NOTICE|SECURITY|CONTRIBUTING|CODE_OF_CONDUCT|AUTHORS|MAINTAINERS)(?:\.[^/]+)?$/i;
const GEN_FILE = /(?:_gen|\.gen|\.pb|\.generated|\.min)\.[^./]+$/i;
const DOC_PATH = /(?:^|\/)(?:docs?|documentation|website|site|wiki|guides?)\//i;
const DOC_EXT = /\.(?:md|mdx|rst|txt|adoc|html?|ya?ml|toml)$/i;
const TEST_PATH = /(?:^|\/)(?:tests?|__tests__|specs?|testdata|fixtures?|mocks?|__mocks__|e2e|integration)\//i;
const TEST_FILE = /(?:(?:_test|\.test|\.spec|_spec)\.[^./]+$|(?:Test|Spec)\.(?:java|kt|cs|swift|ts|tsx|js|jsx|py|rb|php)$)/;

export function classifyRole(rel: string): FileRole {
  const f = rel.replace(/\\/g, '/');
  if (META_PATH.test(f) || META_FILE.test(f) || GEN_FILE.test(f)) return ROLE_META;
  if (DOC_PATH.test(f) || DOC_EXT.test(f)) return ROLE_DOC;
  if (TEST_PATH.test(f) || TEST_FILE.test(f)) return ROLE_TEST;
  return ROLE_IMPL;
}

export function normalizedStem(rel: string): string {
  const base = path.posix.basename(rel.replace(/\\/g, '/'));
  const noExt = base.replace(/\.[^.]+$/, '');
  const stripped = noExt
    .replace(/(?:_test|\.test|\.spec|_spec)$/i, '')
    .replace(/^test_/i, '')
    .replace(/(?:Test|Spec)$/, '');
  return stripped.toLowerCase();
}

export { splitIndexIdentifiers as splitIdentifiers } from './codeindex-identifiers';

export function fastStem(w: string): string {
  const n = w.length;
  if (n < 5) return w;
  if (n >= 6 && w.endsWith('ies')) return `${w.slice(0, -3)}y`;
  if (n >= 6 && w.endsWith('ing')) {
    const s = w.slice(0, -3);
    if (s.length >= 3) return s.length >= 4 && s[s.length - 1] === s[s.length - 2] ? s.slice(0, -1) : s;
  }
  if (n >= 5 && w.endsWith('ed')) {
    const s = w.slice(0, -2);
    if (s.length >= 3) return s.length >= 4 && s[s.length - 1] === s[s.length - 2] ? s.slice(0, -1) : s;
  }
  if (n >= 5 && w.endsWith('es') && !w.endsWith('ses') && !w.endsWith('tes')) return w.slice(0, -2);
  if (n >= 4 && w.endsWith('s') && !w.endsWith('ss') && !w.endsWith('us') && !w.endsWith('is')) return w.slice(0, -1);
  return w;
}

const ASCII_OR_CJK = /[A-Za-z0-9_]+|[\u4e00-\u9fff]+/g;

/** Fast ASCII+CJK code tokenizer: splits camelCase & snake_case, keeps whole identifier + stemmed parts. */
export function codeTerms(text: string, maxTokens = 4000): string[] {
  const out: string[] = [];
  ASCII_OR_CJK.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ASCII_OR_CJK.exec(text)) !== null) {
    if (out.length >= maxTokens) break;
    const raw = m[0];
    const c0 = raw.charCodeAt(0);
    if (c0 >= 0x4e00 && c0 <= 0x9fff) {
      if (raw.length === 1) {
        out.push(raw);
      } else {
        for (let i = 0; i < raw.length - 1 && out.length < maxTokens; i++) out.push(raw.slice(i, i + 2));
      }
      continue;
    }
    if (raw.length < 2 || raw.length > 64) continue;
    const lower = raw.toLowerCase();
    if (c0 >= 48 && c0 <= 57 && /^\d+$/.test(raw)) {
      if (raw.length >= 3 && raw.length <= 5) out.push(raw);
      continue;
    }
    const stemmedWhole = fastStem(lower);
    if (!STOP.has(lower) && !STOP.has(stemmedWhole)) out.push(stemmedWhole);

    let hasSplit = false;
    let start = 0;
    for (let i = 0; i <= raw.length; i++) {
      const ch = i < raw.length ? raw.charCodeAt(i) : 95;
      const prev = i > 0 ? raw.charCodeAt(i - 1) : 95;
      const next = i + 1 < raw.length ? raw.charCodeAt(i + 1) : 0;
      const isBreak =
        i === raw.length ||
        ch === 95 ||
        (prev >= 97 && prev <= 122 && ch >= 65 && ch <= 90) ||
        (prev >= 48 && prev <= 57 && ((ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122))) ||
        (prev >= 65 && prev <= 90 && ch >= 65 && ch <= 90 && next >= 97 && next <= 122);
      if (isBreak) {
        if (i > start && (start > 0 || i < raw.length)) {
          hasSplit = true;
          const part = raw.slice(start, i).toLowerCase();
          if (part.length >= 2) {
            const sp = fastStem(part);
            if (sp !== stemmedWhole && !STOP.has(part) && !STOP.has(sp)) out.push(sp);
          }
        }
        start = ch === 95 ? i + 1 : i;
      }
    }
    if (hasSplit && lower.includes('_')) {
      const joined = lower.replace(/_/g, '');
      if (joined.length >= 4 && joined.length <= 40 && joined !== stemmedWhole && !STOP.has(joined)) out.push(joined);
    }
  }
  return out;
}

const SHORT_ACRONYM_STOP = new Set([
  'is', 'in', 'on', 'to', 'of', 'or', 'if', 'at', 'by', 'no', 'so', 'up', 'do', 'go', 'be', 'as', 'an', 'it',
  'my', 'we', 'us', 'ok', 'am', 'pm', 'he', 'me', 'vs', 'eg', 'ie', 're', 'v1', 'v2', 'v3', 'v4',
]);

export interface QuerySignals {
  allTerms: string[];
  highTerms: string[];
  compounds: string[];
  exactStrings: string[];
  /** Uppercase short acronyms (e.g. FS, IO, DB, TLS, TTY) allowed to match 2-char file stems directly. */
  acronyms: string[];
  roleIntent: { test: boolean; doc: boolean; meta: boolean };
}

/** Extract code-like spans, quoted diagnostics, identifier compounds, and role intent from a user query or issue text. */
export function extractQuerySignals(query: string): QuerySignals {
  const highSet = new Set<string>();
  const exactSet = new Set<string>();
  const acronymSet = new Set<string>();

  for (const m of query.matchAll(/`([^`\n]{2,80})`/g)) {
    const inner = m[1].trim();
    if (inner.length >= 2 && inner.length <= 60) exactSet.add(inner.toLowerCase());
    for (const t of codeTerms(inner, 30)) highSet.add(t);
  }
  // Quoted diagnostic/error literals outside code fences (guarding single quotes against contractions like don't / it's)
  const outsideFences = query.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ');
  for (const m of outsideFences.matchAll(/"([^"\r\n]{4,70})"|(?:^|[\s([:=])'([^'\r\n]{4,70})'(?=$|[\s.,;:?!)\]])/g)) {
    const inner = (m[1] ?? m[2] ?? '').trim();
    if (inner.length < 4 || inner.length > 64) continue;
    const toks = codeTerms(inner, 16);
    const hasSignal = toks.length > 0 || /[\u4e00-\u9fff]{2,}/.test(inner);
    if (!hasSignal) continue;
    exactSet.add(inner.toLowerCase());
    for (const t of toks) highSet.add(t);
  }
  for (const m of query.matchAll(/\b(?:[A-Za-z0-9_-]+\/)+[A-Za-z0-9_.-]+\b/g)) {
    exactSet.add(m[0].toLowerCase());
    for (const t of pathTerms(m[0], 20)) highSet.add(t);
  }
  for (const m of query.matchAll(/\b(?:[a-z]+[A-Z][A-Za-z0-9]*|[A-Z][a-z]+[A-Z][A-Za-z0-9]*|[a-z]+_[a-z0-9_]+)\b/g)) {
    exactSet.add(m[0].toLowerCase());
    for (const t of codeTerms(m[0], 10)) highSet.add(t);
  }
  for (const [name] of query.matchAll(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g)) {
    if (name.length < 4 || name.length > 60) continue;
    const lower = name.toLowerCase();
    exactSet.add(lower);
    const joined = lower.replace(/_/g, '');
    if (joined.length >= 4) exactSet.add(joined);
    for (const t of codeTerms(name, 10)) highSet.add(t);
  }
  for (const [name, owner, member] of query.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)(?:\.|::)([A-Za-z_][A-Za-z0-9_]{2,})\b/g)) {
    if (name.includes('.') && /^(?:[cm]?[jt]sx?|py|go|rs|md|json|css|html|ya?ml|toml|sql|sh)$/i.test(member)) continue;
    exactSet.add(name.toLowerCase());
    exactSet.add(member.toLowerCase());
    for (const t of [...codeTerms(owner, 6), ...codeTerms(member, 6)]) highSet.add(t);
  }
  for (const m of query.matchAll(/\b[A-Z]{2,6}\b/g)) {
    const low = m[0].toLowerCase();
    if (!SHORT_ACRONYM_STOP.has(low) && !STOP.has(low)) {
      acronymSet.add(low);
      if (low.length >= 3) highSet.add(low);
    }
  }
  for (const m of query.matchAll(/(?:^|\s)(--?[a-zA-Z][a-zA-Z0-9-]{1,30})\b/g)) {
    const flag = m[1].replace(/^-+/, '').toLowerCase();
    if (flag.length >= 2) {
      exactSet.add(m[1].toLowerCase());
      for (const t of codeTerms(flag, 6)) highSet.add(t);
    }
  }

  const rawTerms = codeTerms(query, 600);
  const freq = new Map<string, number>();
  for (const t of rawTerms) freq.set(t, (freq.get(t) ?? 0) + 1);
  const allTerms = [...freq.keys()];

  const compounds = new Set<string>();
  const words = query.replace(/```[\s\S]*?```/g, ' ').match(/[A-Za-z]{2,20}/g)?.map((w) => w.toLowerCase()) ?? [];
  const contentWord = (w: string) => w.length >= 3 && !STOP.has(w);
  const addCompound = (joined: string, min: number, max: number) => {
    if (joined.length < min || joined.length > max || compounds.size >= 40) return;
    compounds.add(joined);
    if (compounds.size < 40) compounds.add(fastStem(joined));
  };
  for (let i = 0; i + 1 < words.length && compounds.size < 40; i++) {
    const a = words[i], b = words[i + 1], c = words[i + 2];
    if (!contentWord(a)) continue;
    if (contentWord(b)) addCompound(a + b, 7, 32);
    if (c && contentWord(c) && (contentWord(b) || /^(in|to|of|on|by|at|or)$/.test(b))) {
      addCompound(a + b + c, 9, 42);
    }
  }

  const headText = query.slice(0, 600);
  const roleIntent = {
    test: /\b(?:unit\s+test|test\s+suite|test\s+case|fixture|mock|spec\s+file|flaky\s+test)\b|测试文件|单元测试/i.test(headText),
    doc: /\b(?:readme|documentation|markdown|changelog|guide\s+doc|website\s+docs?)\b|文档|说明文档/i.test(headText),
    meta: /\b(?:github\s+actions?|workflow|issue\s+template|ci\s+pipeline|example\s+app)\b/i.test(headText),
  };

  return {
    allTerms,
    highTerms: [...highSet],
    compounds: [...compounds],
    exactStrings: [...exactSet],
    acronyms: [...acronymSet],
    roleIntent,
  };
}

/** Extract the primary defined identifier name from a single outline definition line. */
export function extractDefSymbol(head: string, ext: string): string | null {
  const s = head.trim();
  if (!s) return null;
  let m: RegExpMatchArray | null = null;
  if (ext === '.go') {
    m = s.match(/^func\s+(?:\([^)]+\)\s+)?([A-Za-z_]\w*)/) ?? s.match(/^(?:type|var|const)\s+([A-Za-z_]\w*)/);
  } else if (ext === '.py') {
    m = s.match(/^(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)/) ?? s.match(/^([A-Za-z_][A-Za-z0-9_]{3,})\s*(?::[^=]+)?=/);
  } else if (ext === '.rs') {
    m = s.match(/^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:fn|struct|enum|trait|mod|type|const|static)\s+([A-Za-z_]\w*)/);
  } else {
    m =
      s.match(/(?:function\*?|class|interface|type|enum|record|struct|trait|protocol|module|namespace|def|fun|fn|sub)\s+([A-Za-z_$]\w*)/) ??
      s.match(/^(?:export\s+(?:default\s+)?|declare\s+)?(?:const|let|var)\s+([A-Za-z_$]\w*)\s*(?:=|:)/) ??
      s.match(/^(?:public|private|protected|static|async|readonly|override|get|set|\s)*([A-Za-z_$]\w*)\s*(?:<[^>]*>)?\s*\(/);
  }
  if (!m) return null;
  const sym = m[1].toLowerCase();
  if (sym.length < 4 || GENERIC_SYM.has(sym)) return null;
  return sym;
}

/** Extract lightweight import targets (repo-relative stems, @/ or ~/ root aliases, and monorepo subpaths) from file text. */
export function extractImports(text: string, rel: string, ext: string): string[] {
  const out = new Set<string>();
  const dir = path.posix.dirname(rel.replace(/\\/g, '/'));
  const addRel = (spec: string) => {
    if (spec.startsWith('.')) {
      const joined = path.posix.normalize(dir === '.' ? spec : `${dir}/${spec}`).replace(/\.[^./]+$/, '');
      if (joined && !joined.startsWith('..')) out.add(joined.toLowerCase());
      return;
    }
    const cleanSpec = spec.replace(/\.[^./]+$/, '');
    const aliasRest = /^(?:@|~)\/(.+)$/.exec(cleanSpec)?.[1];
    if (aliasRest) {
      const norm = aliasRest.toLowerCase();
      out.add(norm);
      if (!norm.startsWith('src/')) out.add(`src/${norm}`);
      if (!norm.startsWith('app/')) out.add(`app/${norm}`);
      const segs = norm.split('/').filter(Boolean);
      if (segs.length > 2) out.add(segs.slice(-2).join('/'));
      const last = segs[segs.length - 1];
      if (last && last.length >= 3) out.add(last);
      return;
    }
    const parts = cleanSpec.split('/').filter(Boolean);
    if (parts[0]?.startsWith('@') && parts.length >= 3) {
      const pkg = parts[1].toLowerCase();
      const sub = parts.slice(2).join('/').toLowerCase();
      out.add(sub);
      out.add(`src/${sub}`);
      out.add(`${pkg}/src/${sub}`);
    }
    if (parts.length >= 2) {
      out.add(parts.join('/').toLowerCase());
      if (parts.length > 2) out.add(parts.slice(-2).join('/').toLowerCase());
    }
    if (parts.length >= 1) {
      const last = parts[parts.length - 1].toLowerCase();
      if (last.length >= 3) out.add(last);
    }
  };

  const head = text.length > 8000 ? text.slice(0, 8000) : text;
  if (ext === '.ts' || ext === '.tsx' || ext === '.mts' || ext === '.cts' || ext === '.js' || ext === '.jsx' || ext === '.mjs' || ext === '.cjs' || ext === '.vue' || ext === '.svelte') {
    for (const m of head.matchAll(/(?:from|import)\s+['"]([^'"]+)['"]|(?:require|import)\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      const spec = m[1] || m[2];
      if (spec) addRel(spec);
    }
  } else if (ext === '.go') {
    for (const m of head.matchAll(/^\s*(?:[A-Za-z_]\w*\s+)?"([^"\n]+)"/gm)) {
      if (m[1].includes('/')) addRel(m[1]);
    }
  } else if (ext === '.py') {
    for (const m of head.matchAll(/^\s*(?:from\s+([.\w]+)\s+import\s+\(?([^\n#)]+)|import\s+([\w.]+))/gm)) {
      const rawMod = m[1] || m[3] || '';
      const imported = m[2] ?? '';
      const dots = /^\.+/.exec(rawMod)?.[0].length ?? 0;
      const rest = rawMod.slice(dots).replace(/\./g, '/');
      if (dots > 0) {
        const up = '../'.repeat(dots - 1);
        addRel(`./${up}${rest || '__init__'}`);
        if (imported) {
          for (const rawItem of imported.split(',').slice(0, 4)) {
            const ident = rawItem.trim().split(/\s+as\s+/i)[0]?.trim();
            if (ident && /^\w+$/.test(ident) && ident !== '*') addRel(`./${up}${rest ? `${rest}/${ident}` : ident}`);
          }
        }
      } else if (rest) {
        addRel(rest);
        if (imported) {
          for (const rawItem of imported.split(',').slice(0, 4)) {
            const ident = rawItem.trim().split(/\s+as\s+/i)[0]?.trim();
            if (ident && /^\w+$/.test(ident) && ident !== '*') addRel(`${rest}/${ident}`);
          }
        }
      }
    }
  } else if (ext === '.rs') {
    for (const m of head.matchAll(/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:use\s+(?:crate|super|self)::([\w:]+)|mod\s+(\w+)\s*;)/gm)) {
      if (m[2]) addRel(`./${m[2]}`);
      else if (m[1]) addRel(m[1].replace(/::/g, '/'));
    }
  } else if (ext === '.c' || ext === '.cc' || ext === '.cpp' || ext === '.h' || ext === '.hpp') {
    for (const m of head.matchAll(/^\s*#include\s+"([^"]+)"/gm)) addRel(m[1]);
  }
  return [...out].slice(0, 40);
}

export interface PieceSpan {
  start: number;
  end: number;
  def: number;
  head: string;
  sym: string | null;
}

/** Cut a file's lines into definition-anchored pieces, preserving owning definition on long functions (>160 lines). */
export function cutFilePieces(lines: string[], ext: string): PieceSpan[] {
  const defs = definitionLines(lines.join('\n'), ext);
  const out: PieceSpan[] = [];
  const pushWindows = (s: number, e: number, ownerDef: number | null) => {
    const ownerHead = ownerDef !== null ? (lines[ownerDef]?.trim() ?? '') : '';
    const ownerSym = ownerHead ? extractDefSymbol(ownerHead, ext) : null;
    for (let i = s; i < e; i += 50) {
      const we = Math.min(e, i + 60);
      const localDef = ownerDef !== null ? ownerDef : i;
      const head = ownerHead || (lines[i]?.trim() ?? '');
      out.push({ start: i, end: we, def: localDef, head: head.slice(0, 200), sym: ownerSym });
    }
  };
  if (!defs || defs.length === 0) {
    pushWindows(0, lines.length, null);
    return out;
  }
  const starts = defs.map((d) => {
    let s = d;
    while (s > 0 && /^\s*(?:\/\/|#|\/\*|\*|"""|'''|@|\[)/.test(lines[s - 1])) s--;
    return s;
  });
  if (starts[0] > 4) pushWindows(0, starts[0], null);
  for (let i = 0; i < defs.length; i++) {
    const s = i === 0 ? starts[i] : Math.max(starts[i], defs[i - 1] + 1);
    const e = i + 1 < defs.length ? Math.max(defs[i] + 1, starts[i + 1]) : lines.length;
    if (e - s > 160) {
      pushWindows(s, e, defs[i]);
    } else {
      const head = (lines[defs[i]]?.trim() ?? '').slice(0, 200);
      out.push({ start: s, end: e, def: defs[i], head, sym: extractDefSymbol(head, ext) });
    }
  }
  return out;
}
