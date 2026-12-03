import path from 'node:path';
import fs from 'node:fs/promises';
import { normalizeForCompare } from '../util/paths';
import { decodeFile } from '../util/text';
import { extractExportContracts, hasBreakingOrSemanticContractChange, type ExportContract } from './export-probe';
import { parse as parseJsonc, printParseErrorCode, type ParseError } from 'jsonc-parser';
import { parseDocument } from 'yaml';
import { capture, which } from '../util/proc';
import { debug } from '../util/log';
import { peekWarmImporters } from './codeindex';
import { runRipgrep } from './ripgrep';
import { detectShell } from './shell';

const LOADERS: Record<string, 'ts' | 'tsx' | 'js' | 'jsx'> = {
  '.ts': 'ts',
  '.mts': 'ts',
  '.cts': 'ts',
  '.tsx': 'tsx',
  '.js': 'js',
  '.mjs': 'js',
  '.cjs': 'js',
  '.jsx': 'jsx',
};

let python: string | null | undefined;
let noGofmt = false;

/**
 * Cheap syntax check run after every edit. Catching a broken bracket or indentation right away
 * saves the model a failing build later and keeps the error next to the edit that caused it.
 */
export async function syntaxCheck(file: string, content: string): Promise<string[]> {
  const ext = path.extname(file).toLowerCase();
  const base = path.basename(file).toLowerCase();
  try {
    if (LOADERS[ext]) return await checkScript(content, LOADERS[ext], ext);
    if (ext === '.json' || ext === '.jsonc') return checkJson(content, ext === '.jsonc' || /^(tsconfig|jsconfig).*\.json$|settings\.json$|devcontainer\.json$/.test(base) || file.includes('.vscode'));
    if (ext === '.yaml' || ext === '.yml') return checkYaml(content);
    if (ext === '.py' || ext === '.pyi') return await checkPython(content);
    if (ext === '.go') return await checkGo(content);
    if (ext === '.sh' || ext === '.bash' || ext === '.zsh') return await checkShell(content, ext);
  } catch (e) {
    debug('diagnostics', `could not check ${file}`, String((e as Error)?.message ?? e));
    return [];
  }
  return [];
}

async function checkScript(content: string, loader: 'ts' | 'tsx' | 'js' | 'jsx', ext: string): Promise<string[]> {
  // Loaded on first use: esbuild reads ESBUILD_BINARY_PATH when it loads, and the desktop app sets it at startup.
  const { transform } = await import('esbuild');
  try {
    const res = await transform(content, { loader, logLevel: 'silent', format: ext === '.cjs' ? 'cjs' : 'esm', target: 'esnext' });
    const dupWarnings = (res.warnings ?? []).filter((w) => w.id === 'duplicate-object-key' || w.id === 'duplicate-class-member' || /duplicate (?:key|member)\b/i.test(w.text));
    return dupWarnings.slice(0, 4).map((w) => `[hazard] ${w.location ? `line ${w.location.line}:${w.location.column + 1}: ${w.text}` : w.text}`);
  } catch (e) {
    const errors = (e as { errors?: { text: string; location?: { line: number; column: number; lineText?: string } }[] }).errors;
    // No parse errors means esbuild itself failed (missing binary, stopped service): not the file's fault.
    if (!errors?.length) throw e;
    return errors.slice(0, 5).map((er) => (er.location ? `line ${er.location.line}:${er.location.column + 1}: ${er.text}` : er.text));
  }
}

function checkJson(content: string, allowComments: boolean): string[] {
  const errors: ParseError[] = [];
  parseJsonc(content, errors, { allowTrailingComma: allowComments, disallowComments: !allowComments });
  return errors.slice(0, 5).map((er) => `offset ${er.offset} (line ${lineAt(content, er.offset)}): ${printParseErrorCode(er.error)}`);
}

function checkYaml(content: string): string[] {
  const doc = parseDocument(content, { prettyErrors: false });
  return doc.errors.slice(0, 5).map((er) => `line ${(er.linePos?.[0]?.line ?? 0) || '?'}: ${er.message.split('\n')[0]}`);
}

const PYTHON_CHECK_SCRIPT = [
  'import ast, sys',
  'src = sys.stdin.buffer.read()',
  'try:',
  '    tree = ast.parse(src)',
  'except SyntaxError as e:',
  '    print(f"line {e.lineno}:{e.offset or 0}: {e.msg}")',
  '    sys.exit(0)',
  'NON_CALL = (ast.Dict, ast.List, ast.Tuple, ast.Set, ast.Constant, ast.DictComp, ast.ListComp, ast.SetComp)',
  'NON_CALL_NAMES = {"dict", "list", "set", "tuple", "frozenset", "int", "float", "str", "bool", "bytes", "bytearray", "defaultdict", "Counter", "deque"}',
  'def is_non_callable(v):',
  '    if isinstance(v, NON_CALL): return True',
  '    if isinstance(v, ast.Call):',
  '        f = v.func',
  '        nm = f.id if isinstance(f, ast.Name) else (f.attr if isinstance(f, ast.Attribute) else "")',
  '        return nm in NON_CALL_NAMES',
  '    return False',
  'for node in ast.walk(tree):',
  '    if not isinstance(node, ast.ClassDef): continue',
  '    methods = {}',
  '    for item in node.body:',
  '        if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):',
  '            decs = {(d.id if isinstance(d, ast.Name) else (d.attr if isinstance(d, ast.Attribute) else "")) for d in item.decorator_list}',
  '            if not (decs & {"property", "cached_property"}): methods[item.name] = item.lineno',
  '    if not methods: continue',
  '    seen = set()',
  '    for item in node.body:',
  '        if not isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)) or not item.args.args: continue',
  '        self_name = item.args.args[0].arg',
  '        for sub in ast.walk(item):',
  '            targets, val = ([], None)',
  '            if isinstance(sub, ast.Assign): targets, val = sub.targets, sub.value',
  '            elif isinstance(sub, ast.AnnAssign) and sub.value is not None: targets, val = [sub.target], sub.value',
  '            if val is None or not is_non_callable(val): continue',
  '            for t in targets:',
  '                if isinstance(t, ast.Attribute) and isinstance(t.value, ast.Name) and t.value.id == self_name and t.attr in methods and t.attr not in seen:',
  '                    seen.add(t.attr)',
  '                    print(f"[hazard] line {sub.lineno}: instance attribute \'self.{t.attr}\' shadows method \'{t.attr}()\' defined at line {methods[t.attr]} on class {node.name} (calling it raises TypeError)")',
].join('\n');

async function checkPython(content: string): Promise<string[]> {
  if (python === undefined) python = which('python') ?? which('python3');
  if (!python) return [];
  const r = await capture(python, ['-c', PYTHON_CHECK_SCRIPT], { input: content, timeoutMs: 8000 });
  return r.stdout
    .trim()
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 5);
}

type ParseProblem = { line: number; column?: number; message: string };
function formatProblem({ line, column, message }: ParseProblem): string {
  return `line ${line}${column === undefined ? '' : `:${column}`}: ${message}`;
}

async function checkGo(content: string): Promise<string[]> {
  if (noGofmt) return [];
  const res = await capture('gofmt', ['-e'], { input: content, timeoutMs: 4000 });
  if (res.code === null) noGofmt = true;
  if (!res.code) return [];
  const problems: ParseProblem[] = [];
  for (const line of res.stderr.split(/\r?\n/)) {
    const m = /^(?:<standard input>|stdin):(\d+):(\d+):\s*(.+)$/.exec(line);
    if (m) problems.push({ line: Number(m[1]), column: Number(m[2]), message: m[3].trim() });
    if (problems.length === 8) break;
  }
  return problems.map(formatProblem);
}

async function checkShell(content: string, ext: string): Promise<string[]> {
  let exe: string | null;
  if (ext === '.zsh') exe = which('zsh');
  else {
    const sh = detectShell('bash');
    if (sh.fallback || !['bash', 'sh', 'zsh'].includes(sh.kind)) return [];
    exe = sh.path;
  }
  if (!exe) return [];
  const res = await capture(exe, ['-n'], { input: content.replace(/\r\n/g, '\n'), timeoutMs: 4000 });
  if (!res.code) return [];
  const messages = new Map<string, number>();
  for (const line of res.stderr.split(/\r?\n/)) {
    const m = /(?:line\s+(\d+)|:(\d+)):\s*(.+)$/.exec(line);
    if (m && !messages.has(m[3].trim())) messages.set(m[3].trim(), Number(m[1] || m[2]));
    if (messages.size === 5) break;
  }
  return [...messages].map(([message, line]) => formatProblem({ line, message }));
}

const GENERIC_PUBLIC_IGNORE = new Set(['main', 'init', 'default', 'setup', 'teardown', 'run', 'start', 'stop', 'close', 'open', 'get', 'set', 'new']);
const RADAR_EXT = new Set([...Object.keys(LOADERS), '.go', '.py', '.rs']);

export function extractPublicSymbols(text: string, ext: string): Set<string> {
  const names = new Set<string>();
  if (LOADERS[ext]) {
    for (const m of text.matchAll(/\bexport\s+(?:declare\s+)?(?:async\s+)?(?:function\*?|class|abstract\s+class|const|let|var|interface|type|enum)\s+([A-Za-z_$][\w$]*)/g)) names.add(m[1]);
    for (const m of text.matchAll(/\bexport\s*(?:type\s*)?\{([^}]+)\}/g)) {
      for (const item of m[1].split(',')) {
        const alias = /^(?:type\s+)?(?:[A-Za-z_$][\w$]*\s+as\s+)?([A-Za-z_$][\w$]*)$/.exec(item.trim());
        if (alias) names.add(alias[1]);
      }
    }
  } else if (ext === '.go') {
    for (const m of text.matchAll(/^func\s+([A-Z]\w*)\s*[(\[]|^(?:type|var|const)\s+([A-Z]\w*)\b/gm)) names.add(m[1] || m[2]);
  } else if (ext === '.py') {
    for (const m of text.matchAll(/^(?:async\s+)?def\s+([A-Za-z]\w*)\s*\(|^class\s+([A-Za-z]\w*)\b/gm)) {
      const name = m[1] || m[2];
      if (!name.startsWith('test_')) names.add(name);
    }
  } else if (ext === '.rs') {
    for (const m of text.matchAll(/^\s*pub(?:\([^)]*\))?\s+(?:async\s+)?(?:unsafe\s+)?(?:fn|struct|enum|trait|type|const|static)\s+([A-Za-z_]\w*)/gm)) {
      if (!/^(?:new|default|from|fmt)$/.test(m[1])) names.add(m[1]);
    }
  }
  return names;
}

function escapeIdentRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripNonCodeKeepLines(text: string, ext: string): string {
  const py = ext === '.py' || ext === '.pyi';
  const js = Boolean(LOADERS[ext]);
  const tplBraces: number[] = [];
  let out = '';
  let i = 0;
  const pushBlank = (chunk: string) => {
    for (let k = 0; k < chunk.length; k++) out += chunk[k] === '\n' ? '\n' : ' ';
  };
  const scanTemplateStatic = (start: number): number => {
    let j = start;
    while (j < text.length) {
      if (text[j] === '\\') {
        j += 2;
        continue;
      }
      if (text[j] === '$' && text[j + 1] === '{') {
        pushBlank(text.slice(start, j + 2));
        tplBraces.push(0);
        return j + 2;
      }
      if (text[j] === '`') {
        pushBlank(text.slice(start, j + 1));
        return j + 1;
      }
      j++;
    }
    pushBlank(text.slice(start));
    return text.length;
  };
  while (i < text.length) {
    const ch = text[i];
    const next2 = text.slice(i, i + 3);
    if (py && (next2 === '"""' || next2 === "'''")) {
      const end = text.indexOf(next2, i + 3);
      const span = end >= 0 ? text.slice(i, end + 3) : text.slice(i);
      pushBlank(span);
      i += span.length;
      continue;
    }
    if (!py && ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      const span = end >= 0 ? text.slice(i, end + 2) : text.slice(i);
      pushBlank(span);
      i += span.length;
      continue;
    }
    if ((py && ch === '#') || (!py && ch === '/' && text[i + 1] === '/')) {
      const nl = text.indexOf('\n', i);
      const span = nl >= 0 ? text.slice(i, nl) : text.slice(i);
      pushBlank(span);
      i += span.length;
      continue;
    }
    if (tplBraces.length) {
      if (ch === '{') {
        tplBraces[tplBraces.length - 1]++;
        out += ch;
        i++;
        continue;
      }
      if (ch === '}') {
        if (tplBraces[tplBraces.length - 1] > 0) {
          tplBraces[tplBraces.length - 1]--;
          out += ch;
          i++;
          continue;
        }
        tplBraces.pop();
        out += ' ';
        i = scanTemplateStatic(i + 1);
        continue;
      }
    }
    if (js && ch === '`') {
      out += ' ';
      i = scanTemplateStatic(i + 1);
      continue;
    }
    if (ch === '"' || ch === "'" || (!py && ch === '`')) {
      if (ext === '.rs' && ch === "'") {
        // Rust lifetime `'a` vs char literal `'x'`: only consume when closed on the same char/escape.
        const m = /^'(?:\\.|[^'\\\n])'/.exec(text.slice(i));
        if (!m) {
          out += ch;
          i++;
          continue;
        }
        pushBlank(m[0]);
        i += m[0].length;
        continue;
      }
      const quote = ch;
      let j = i + 1;
      while (j < text.length) {
        if (text[j] === '\\') {
          j += 2;
          continue;
        }
        if (quote !== '`' && text[j] === '\n') break;
        if (text[j] === quote) {
          j++;
          break;
        }
        j++;
      }
      pushBlank(text.slice(i, j));
      i = j;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

export function extractImportedSymbols(text: string, ext: string): Set<string> {
  const code = stripNonCodeKeepLines(text, ext);
  const names = new Set<string>();
  if (LOADERS[ext]) {
    for (const m of code.matchAll(/^\s*import\s+([\s\S]*?)\s+from\s+/gm)) {
      const clause = m[1].trim();
      const braceStart = clause.indexOf('{');
      const head = (braceStart >= 0 ? clause.slice(0, braceStart) : clause).replace(/,\s*$/, '').trim();
      if (head) {
        const ns = /^\*\s+as\s+([A-Za-z_$][\w$]*)$/.exec(head);
        const def = /^(?:type\s+)?([A-Za-z_$][\w$]*)$/.exec(head);
        if (ns) names.add(ns[1]);
        else if (def) names.add(def[1]);
      }
      if (braceStart >= 0) {
        const braceEnd = clause.indexOf('}', braceStart);
        const inner = braceEnd >= 0 ? clause.slice(braceStart + 1, braceEnd) : clause.slice(braceStart + 1);
        for (const item of inner.split(',')) {
          const alias = /^(?:type\s+)?(?:[A-Za-z_$][\w$]*\s+as\s+)?([A-Za-z_$][\w$]*)$/.exec(item.trim());
          if (alias) names.add(alias[1]);
        }
      }
    }
  } else if (ext === '.py') {
    for (const m of code.matchAll(/^[ \t]*from\s+([A-Za-z_.]\w*(?:\.[A-Za-z_]\w*)*|\.+[A-Za-z_.]*)\s+import\s+(?:\(([\s\S]*?)\)|([^\n]+))/gm)) {
      if (m[1] === '__future__') continue;
      const body = (m[2] ?? m[3] ?? '').replace(/\\\n/g, ' ');
      for (const item of body.split(',')) {
        const tok = item.trim();
        if (!tok || tok === '*') continue;
        const alias = /^(?:[A-Za-z_]\w*\s+as\s+)?([A-Za-z_]\w*)$/.exec(tok);
        if (alias) names.add(alias[1]);
      }
    }
    for (const m of code.matchAll(/^[ \t]*import\s+([^\n]+)/gm)) {
      for (const item of m[1].split(',')) {
        const tok = item.trim();
        const asMatch = /^[A-Za-z_][\w.]*\s+as\s+([A-Za-z_]\w*)$/.exec(tok);
        if (asMatch) names.add(asMatch[1]);
        else {
          const bare = /^([A-Za-z_]\w*)(?:\.[\w.]+)?$/.exec(tok);
          if (bare) names.add(bare[1]);
        }
      }
    }
  } else if (ext === '.go') {
    const addSpec = (spec: string, rawPath: string) => {
      const alias = spec.trim();
      if (alias === '_' || alias === '.') return;
      if (alias) names.add(alias);
      else {
        const seg = rawPath.split('/').pop() ?? '';
        if (/^[A-Za-z_]\w*$/.test(seg)) names.add(seg);
      }
    };
    for (const m of text.matchAll(/^\s*import\s+(?:([A-Za-z_.]\w*)\s+)?"([^"]+)"/gm)) addSpec(m[1] ?? '', m[2]);
    for (const m of text.matchAll(/^\s*import\s*\(([\s\S]*?)\)/gm)) {
      for (const line of m[1].split(/\r?\n/)) {
        const lm = /^\s*(?:([A-Za-z_.]\w*)\s+)?"([^"]+)"/.exec(line);
        if (lm) addSpec(lm[1] ?? '', lm[2]);
      }
    }
  } else if (ext === '.rs') {
    for (const m of code.matchAll(/^\s*(?:pub(?:\([^)]*\))?\s+)?use\s+([^;]+);/gm)) {
      const clause = m[1].trim();
      const brace = clause.indexOf('{');
      if (brace >= 0) {
        const end = clause.lastIndexOf('}');
        const inner = end > brace ? clause.slice(brace + 1, end) : clause.slice(brace + 1);
        for (const item of inner.split(',')) {
          const tok = item.trim();
          if (!tok || tok === 'self' || tok === '*') continue;
          const alias = /^(?:[\w:]+\s+as\s+)?([A-Za-z_]\w*)$/.exec(tok);
          if (alias && alias[1] !== 'self') names.add(alias[1]);
        }
      } else {
        const alias = /(?:^|::)([A-Za-z_]\w*)(?:\s+as\s+([A-Za-z_]\w*))?$/.exec(clause);
        const bound = alias?.[2] ?? alias?.[1];
        if (bound && bound !== 'self') names.add(bound);
      }
    }
  }
  return names;
}

function blankImportStatements(code: string, ext: string): string {
  const blank = (m: string) => m.replace(/[^\n]/g, ' ');
  if (LOADERS[ext]) return code
    .replace(/^[ \t]*(?:import|export)\s+(?:type\s+)?(?:[\w$]+[ \t]*,[ \t]*)?(?:\{[^}]*\}|\*[^;\n]*?|[\w$]+)\s+from[ \t]*[^;\n]*;?/gm, blank)
    .replace(/^[ \t]*import[ \t]+[^;\n]*;?/gm, blank);
  if (ext === '.py') {
    return code
      .replace(/^[ \t]*from\s+[A-Za-z_.][\w.]*\s+import\s+\([\s\S]*?\)/gm, blank)
      .replace(/^[ \t]*from\s+[A-Za-z_.][\w.]*\s+import\s+[^\n]+/gm, blank)
      .replace(/^[ \t]*import\s+[^\n]+/gm, blank);
  }
  if (ext === '.go') return code.replace(/^\s*import\s*\([\s\S]*?\)/gm, blank).replace(/^\s*import\s+[^\n]+/gm, blank);
  if (ext === '.rs') return code.replace(/^\s*(?:pub(?:\([^)]*\))?\s+)?use\s+[^;]+;/gm, blank);
  return code;
}

function hasLocalBinding(codeBody: string, sym: string, ext: string): boolean {
  const esc = escapeIdentRe(sym);
  if (LOADERS[ext]) {
    return new RegExp(`\\b(?:function\\*?|class|const|let|var|interface|type|enum)\\s+${esc}\\b`).test(codeBody);
  }
  if (ext === '.py') {
    return (
      new RegExp(`(?:^|\\n)[ \\t]*(?:async\\s+)?(?:def|class)\\s+${esc}\\b`).test(codeBody) ||
      new RegExp(`(?:^|\\n)[ \\t]*${esc}\\s*(?::[^=\\n]+)?=(?!=)`).test(codeBody) ||
      new RegExp(`\\b(?:for|as)\\s+${esc}\\b`).test(codeBody) ||
      new RegExp(`\\bdef\\s+\\w+\\s*\\([^)]*\\b${esc}\\b\\s*(?:[:,=)])`).test(codeBody)
    );
  }
  if (ext === '.go') return new RegExp(`\\b(?:func|type|var|const)\\s+${esc}\\b|\\b${esc}\\s*:=`).test(codeBody);
  if (ext === '.rs') return new RegExp(`\\b(?:fn|struct|enum|trait|type|const|static|mod)\\s+${esc}\\b|\\blet\\s+(?:mut\\s+)?${esc}\\b`).test(codeBody);
  return false;
}

function checkOrphanedImports(relSelf: string, ext: string, beforeText: string, afterText: string): string {
  const beforeImports = extractImportedSymbols(beforeText, ext);
  if (!beforeImports.size) return '';
  const afterImports = extractImportedSymbols(afterText, ext);
  const removed = [...beforeImports].filter((s) => !afterImports.has(s) && s.length >= 2);
  if (!removed.length) return '';

  const afterBody = blankImportStatements(stripNonCodeKeepLines(afterText, ext), ext);
  const bodyLines = afterBody.split('\n');
  const lines: string[] = [];
  for (const sym of removed.slice(0, 6)) {
    if (hasLocalBinding(afterBody, sym, ext)) continue;
    const esc = escapeIdentRe(sym);
    const re = new RegExp(`(?<![.\\w$])${esc}(?![\\w$])${LOADERS[ext] || ext === '.go' ? '(?!\\s*:(?!:))' : ''}`);
    const hitLines: number[] = [];
    for (let i = 0; i < bodyLines.length; i++) {
      if (re.test(bodyLines[i])) hitLines.push(i + 1);
    }
    if (hitLines.length) {
      lines.push(`  \`${sym}\`: ${hitLines.slice(0, 4).map((l) => `${relSelf}:${l}`).join(', ')}${hitLines.length > 4 ? ` (+${hitLines.length - 4} more)` : ''}`);
    }
  }
  return lines.length ? `\n\nBroken-reference check — removed imports still referenced in ${relSelf}:\n${lines.join('\n')}` : '';
}

interface ArityRange {
  min: number;
  max: number;
}

function splitTopLevelItems(raw: string): string[] {
  const items: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '(' || ch === '[' || ch === '{' || ch === '<') depth++;
    else if (ch === ')' || ch === ']' || ch === '}' || ch === '>') {
      if (depth > 0) depth--;
    } else if (ch === ',' && depth === 0) {
      items.push(raw.slice(start, i));
      start = i + 1;
    }
  }
  items.push(raw.slice(start));
  return items.map((s) => s.trim()).filter(Boolean);
}

function findMatchingParen(code: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < code.length; i++) {
    const ch = code[i];
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

export function extractExportedFunctionArities(text: string, ext: string): Map<string, ArityRange> {
  if (LOADERS[ext]) return jsContractArities(extractExportContracts(text, ext));
  const code = stripNonCodeKeepLines(text, ext);
  const counts = new Map<string, number>();
  const arities = new Map<string, ArityRange>();
  const record = (name: string, range: ArityRange | null) => {
    const prev = (counts.get(name) ?? 0) + 1;
    counts.set(name, prev);
    if (prev > 1 || !range) arities.delete(name);
    else arities.set(name, range);
  };

  if (ext === '.py') {
    const re = /^(?:async\s+)?def\s+([A-Za-z]\w*)\s*\(/gm;
    for (const m of code.matchAll(re)) {
      const name = m[1];
      if (name.startsWith('_')) continue;
      const openIdx = m.index! + m[0].length - 1;
      const closeIdx = findMatchingParen(code, openIdx);
      if (closeIdx < 0) continue;
      const params = splitTopLevelItems(code.slice(openIdx + 1, closeIdx));
      let min = 0;
      let max = 0;
      let kwOnly = false;
      for (const p of params) {
        if (p === '/') continue;
        if (p === '*') {
          kwOnly = true;
          continue;
        }
        if (p.startsWith('**')) {
          max = Infinity;
          continue;
        }
        if (p.startsWith('*')) {
          max = Infinity;
          kwOnly = true;
          continue;
        }
        const hasDefault = splitTopLevelEquals(p);
        if (!hasDefault && !kwOnly) min++;
        else if (!hasDefault && kwOnly) {
          // Required keyword-only arg increases minimum total args too.
          min++;
        }
        if (max !== Infinity) max++;
      }
      record(name, { min, max });
    }
  } else if (ext === '.go') {
    const re = /^func\s+(?:\([^)]+\)\s*)?([A-Z]\w*)\s*(?:\[[^\]]*\])?\s*\(/gm;
    for (const m of code.matchAll(re)) {
      const name = m[1];
      const openIdx = m.index! + m[0].length - 1;
      const closeIdx = findMatchingParen(code, openIdx);
      if (closeIdx < 0) continue;
      const params = splitTopLevelItems(code.slice(openIdx + 1, closeIdx));
      let min = 0;
      let max = 0;
      for (const p of params) {
        if (/\.\.\./.test(p)) {
          max = Infinity;
          break;
        }
        min++;
        max++;
      }
      record(name, { min, max });
    }
  } else if (ext === '.rs') {
    const re = /^\s*pub(?:\([^)]*\))?\s+(?:async\s+)?fn\s+([A-Za-z_]\w*)\s*(?:<[^(\n]*>)?\s*\(/gm;
    for (const m of code.matchAll(re)) {
      const name = m[1];
      const openIdx = m.index! + m[0].length - 1;
      const closeIdx = findMatchingParen(code, openIdx);
      if (closeIdx < 0) continue;
      const params = splitTopLevelItems(code.slice(openIdx + 1, closeIdx));
      if (params.length && /^(?:&\s*(?:mut\s+)?|mut\s+)?self\b/.test(params[0])) continue;
      record(name, { min: params.length, max: params.length });
    }
  }
  return arities;
}

function splitTopLevelEquals(param: string): boolean {
  let depth = 0;
  for (let i = 0; i < param.length; i++) {
    const ch = param[i];
    if (ch === '(' || ch === '[' || ch === '{' || ch === '<') depth++;
    else if (ch === ')' || ch === ']' || ch === '}' || ch === '>') {
      if (depth > 0) depth--;
    } else if (ch === '=' && depth === 0 && param[i - 1] !== '=' && param[i + 1] !== '=' && param[i + 1] !== '>') {
      return true;
    }
  }
  return false;
}

function describeArity(r: ArityRange): string {
  if (r.min === r.max) return `${r.min} arg${r.min === 1 ? '' : 's'}`;
  if (r.max === Infinity) return `at least ${r.min} arg${r.min === 1 ? '' : 's'}`;
  return `${r.min}..${r.max} args`;
}

function jsContractArities(contracts: Map<string, ExportContract>) {
  const ranges = new Map<string, ArityRange>();
  for (const [name, c] of contracts) {
    if (!c.params) continue;
    const args = c.params.filter(p => !p.startsWith('this :'));
    ranges.set(name, { min: Math.max(0, args.length - (c.trailingOptionalCount ?? 0)), max: args.at(-1)?.startsWith('...') ? Infinity : args.length });
  }
  return ranges;
}

function stripCommentsKeepStringTokens(line: string, ext: string): string {
  let out = '';
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    const next = line[i + 1];
    if (ext === '.py' && ch === '#') break;
    if (ext !== '.py' && ch === '/' && next === '/') break;
    if (ext !== '.py' && ch === '/' && next === '*') {
      const end = line.indexOf('*/', i + 2);
      if (end < 0) break;
      out += ' '.repeat(end + 2 - i);
      i = end + 2;
      continue;
    }
    if (ch === '"' || ch === "'" || (ch === '`' && (LOADERS[ext] || ext === '.go'))) {
      const quote = ch;
      let j = i + 1;
      while (j < line.length) {
        if (line[j] === '\\') {
          j += 2;
          continue;
        }
        if (line[j] === quote) {
          j++;
          break;
        }
        j++;
      }
      out += `"${'_'.repeat(Math.max(0, j - i - 2))}"`;
      i = j;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function countCallSiteArgs(lineCode: string, sym: string, ext: string): number | null {
  const esc = escapeIdentRe(sym);
  // Skip declarations and method calls (`.sym(` in non-Go languages).
  if (new RegExp(`\\b(?:function\\*?|def|fn|func)\\s+${esc}\\b`).test(lineCode)) return null;
  const prefixGuard = ext === '.go' ? `(?<![\\w$])` : `(?<![.\\w$])`;
  const callRe = new RegExp(`${prefixGuard}${esc}\\s*(?:<[^(\\n]*>)?\\s*\\(`, 'g');
  const m = callRe.exec(lineCode);
  if (!m) return null;
  const openIdx = m.index + m[0].length - 1;
  const closeIdx = findMatchingParen(lineCode, openIdx);
  if (closeIdx < 0) return null; // Multiline call: avoid guessing partial line args.
  const inner = lineCode.slice(openIdx + 1, closeIdx).trim();
  if (!inner) return 0;
  const args = splitTopLevelItems(inner);
  for (const a of args) {
    if (a.startsWith('...') || (ext === '.py' && a.startsWith('*'))) return null;
  }
  return args.length;
}

async function checkSignatureArityMismatch(
  cwd: string,
  absFile: string,
  relSelf: string,
  ext: string,
  beforeText: string,
  afterText: string,
  reported: Set<string>,
  prev?: Map<string, ExportContract>,
  next?: Map<string, ExportContract>,
): Promise<string> {
  const beforeArities = LOADERS[ext] && prev ? jsContractArities(prev) : extractExportedFunctionArities(beforeText, ext);
  if (!beforeArities.size) return '';
  const afterArities = LOADERS[ext] && next ? jsContractArities(next) : extractExportedFunctionArities(afterText, ext);
  const tightened: { sym: string; after: ArityRange }[] = [];
  for (const [sym, prev] of beforeArities) {
    if (sym.length < 3 || GENERIC_PUBLIC_IGNORE.has(sym)) continue;
    const cur = afterArities.get(sym);
    if (!cur) continue;
    if (cur.min > prev.min || cur.max < prev.max) tightened.push({ sym, after: cur });
  }
  if (!tightened.length) return '';
  const targets = tightened.slice(0, 3);
  try {
    const syms = targets.map((t) => t.sym);
    const warm = new Set(peekWarmImporters(cwd, relSelf, syms));
    const wordFlag = syms.some((s) => s.includes('$')) ? [] : ['-w'];
    const args = ['-n', '--no-heading', '--color', 'never', '-F', ...wordFlag, '--max-columns=300', '--max-filesize=512K', '-g', '!.git', '-g', '!node_modules', '-g', '!dist', '-g', '!build', ...syms.flatMap((s) => ['-e', s]), '.'];
    const res = await runRipgrep(args, cwd, AbortSignal.timeout(800));
    const bySym = new Map<string, { file: string; line: number; passed: number }[]>(targets.map((t) => [t.sym, []]));
    for (const row of res.stdout.split(/\r?\n/)) {
      const m = /^(.+?):(\d+):(.*)$/.exec(row);
      if (!m) continue;
      const absHit = path.resolve(cwd, m[1]);
      if (!path.relative(absFile, absHit)) continue;
      const hitExt = path.extname(absHit).toLowerCase();
      if (!RADAR_EXT.has(hitExt)) continue;
      if (!stripNonCodeKeepLines(m[3], hitExt).trim()) continue;
      const cleanLine = stripCommentsKeepStringTokens(m[3], hitExt);
      if (!cleanLine.trim()) continue;
      const file = path.relative(cwd, absHit).split(path.sep).join('/');
      for (const t of targets) {
        const passed = countCallSiteArgs(cleanLine, t.sym, hitExt);
        if (passed === null) continue;
        if (passed < t.after.min || passed > t.after.max) {
          bySym.get(t.sym)!.push({ file, line: Number(m[2]), passed });
        }
      }
    }
    const lines: string[] = [];
    for (const t of targets) {
      const sites = bySym.get(t.sym)!;
      if (!sites.length) continue;
      reported.add(t.sym);
      sites.sort((a, b) => Number(warm.has(b.file)) - Number(warm.has(a.file)) || a.file.localeCompare(b.file) || a.line - b.line);
      lines.push(`  \`${t.sym}\` (now expects ${describeArity(t.after)}): ${sites.slice(0, 4).map((s) => `${s.file}:${s.line} (passes ${s.passed})`).join(', ')}${sites.length > 4 ? ` (+${sites.length - 4} more)` : ''}`);
    }
    return lines.length ? `\n\nSignature-arity check — updated export arity mismatches existing call sites:\n${lines.join('\n')}` : '';
  } catch (e) {
    debug('diagnostics', `could not check arity for ${absFile}`, String(e));
    return '';
  }
}

interface RadarOptions {
  isUnread?: (absPath: string) => boolean;
  excludeAbs?: ReadonlySet<string>;
}

async function unreadReferences(cwd: string, relSelf: string, symbols: string[], opts: RadarOptions): Promise<string> {
  const warm = new Set(peekWarmImporters(cwd, relSelf, symbols));
  const sites: string[] = [];
  let count = 0;
  const names = symbols.map(sym => [sym, new RegExp(`(?<![\\w$])${escapeIdentRe(sym)}(?![\\w$])`)] as const);
  const args = ['-l', '--null', '-F', ...(symbols.some(s => s.includes('$')) ? [] : ['-w']), '--max-filesize=512K',
    '-g', `*{${[...RADAR_EXT].join(',')}}`, '-g', '!node_modules', '-g', '!dist', '-g', '!build', ...symbols.flatMap(s => ['-e', s]), '.'];
  const res = await runRipgrep(args, cwd, AbortSignal.timeout(800));
  const testPath = /(?:^|\/)(?:tests?|specs?|__tests__|fixtures)\/|(?:^|\/)test_[^/]+$|[._](?:test|spec)\./i;
  const files = res.stdout.split('\0').filter(Boolean).map(hit => path.relative(cwd, path.resolve(cwd, hit)).split(path.sep).join('/'));
  files.sort((a, b) => Number(testPath.test(a)) - Number(testPath.test(b)) || Number(warm.has(b)) - Number(warm.has(a)) || a.localeCompare(b));
  for (const file of files) {
    const abs = path.resolve(cwd, file);
    if (file === relSelf || opts.excludeAbs?.has(normalizeForCompare(abs)) || !opts.isUnread?.(abs)) continue;
    const buf = await fs.readFile(abs).catch(() => undefined);
    if (!buf) continue;
    const ext = path.extname(file), text = decodeFile(buf).text;
    const cleaned = blankImportStatements(stripNonCodeKeepLines(text, ext), ext).split('\n');
    const original = text.split('\n');
    for (let i = 0; i < cleaned.length; i++) {
      const referenced = names.filter(([, re]) => re.test(cleaned[i])).map(([sym]) => `\`${sym}\``);
      if (referenced.length && ++count <= 5) sites.push(`  ${referenced.join(', ')}: ${file}:${i + 1} — ${original[i].trim().slice(0, 90)}`);
    }
  }
  return sites.length ? `\n\nUnread call-site radar — changed export contract referenced in unread files:\n${sites.join('\n')}${count > 5 ? ` (+${count - 5} more unread)` : ''}` : '';
}

const GENERIC_FIELD_IGNORE = new Set([
  'id', 'key', 'name', 'type', 'kind', 'mode', 'value', 'data', 'text', 'path', 'url', 'src',
  'code', 'error', 'status', 'title', 'label', 'width', 'height', 'size', 'count', 'index',
  'opts', 'options', 'args', 'input', 'output', 'result', 'item', 'items', 'list', 'children',
]);

function extractContractFields(text: string, ext: string): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const clean = stripNonCodeKeepLines(text, ext);
  if (ext === '.go') {
    const goStructRe = /^type\s+([A-Z]\w*)\s*(?:\[[^\]]*\])?\s+struct\s*\{([^{}]{1,4000})\}/gm;
    for (const gm of clean.matchAll(goStructRe)) {
      const fields = new Set<string>();
      for (const line of gm[2].split('\n')) {
        const trimmed = line.trim();
        const fm = /^([A-Z]\w*(?:\s*,\s*[A-Z]\w*)*)\s+\S/.exec(trimmed);
        if (!fm) continue;
        for (const rawName of fm[1].split(',')) {
          const fn = rawName.trim();
          if (fn.length >= 3 && !GENERIC_FIELD_IGNORE.has(fn.toLowerCase())) fields.add(fn);
        }
      }
      if (fields.size) out.set(gm[1], fields);
    }
    return out;
  }
  if (ext === '.rs') {
    const rsStructRe = /^\s*pub(?:\([^)]*\))?\s+struct\s+([A-Za-z_]\w*)(?:\s*<[^>{]*>)?\s*\{([^{}]{1,4000})\}/gm;
    for (const rm of clean.matchAll(rsStructRe)) {
      const fields = new Set<string>();
      for (const fm of rm[2].matchAll(/(?:^|[,\n])\s*pub(?:\([^)]*\))?\s+([A-Za-z_]\w*)\s*:/g)) {
        if (fm[1] && fm[1].length >= 3 && !GENERIC_FIELD_IGNORE.has(fm[1])) fields.add(fm[1]);
      }
      if (fields.size) out.set(rm[1], fields);
    }
    return out;
  }
  if (!LOADERS[ext]) return out;
  const blockRe = /\bexport\s+(?:interface|type)\s+([A-Za-z_$][\w$]*)(?:\s*<[^>{]*>)?\s*(?:=\s*)?\{([^{}]{1,4000})\}/g;
  let m: RegExpExecArray | null;
  while ((m = blockRe.exec(clean)) !== null) {
    const sym = m[1];
    const fields = new Set<string>();
    for (const fm of m[2].matchAll(/(?:^|[;\n,])\s*(?:readonly\s+)?([A-Za-z_$][\w$]*)\s*\??\s*:/g)) {
      if (fm[1] && fm[1].length >= 3 && !GENERIC_FIELD_IGNORE.has(fm[1])) fields.add(fm[1]);
    }
    if (fields.size) out.set(sym, fields);
  }
  const fnRe = /\bexport\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)(?:\s*<[^>(]*>)?\s*\(\s*\{([^{}()]{1,1200})\}/g;
  while ((m = fnRe.exec(clean)) !== null) {
    const sym = m[1];
    const fields = out.get(sym) ?? new Set<string>();
    for (const raw of m[2].split(',')) {
      const part = raw.trim().replace(/^\.\.\..*$/, '');
      const km = /^([A-Za-z_$][\w$]*)(?:\s*[:=?]|$)/.exec(part);
      if (km && km[1].length >= 3 && !GENERIC_FIELD_IGNORE.has(km[1])) fields.add(km[1]);
    }
    if (fields.size) out.set(sym, fields);
  }
  return out;
}

async function checkContractFieldRipple(
  cwd: string,
  absFile: string,
  relSelf: string,
  ext: string,
  beforeText: string,
  afterText: string,
  opts?: RadarOptions,
): Promise<string> {
  if (!LOADERS[ext] && ext !== '.go' && ext !== '.rs') return '';
  const prevFields = extractContractFields(beforeText, ext);
  if (!prevFields.size) return '';
  const nextFields = extractContractFields(afterText, ext);
  const dropped: { sym: string; fields: string[] }[] = [];
  for (const [sym, pset] of prevFields) {
    if (sym.length < 3 || GENERIC_PUBLIC_IGNORE.has(sym)) continue;
    const nset = nextFields.get(sym);
    if (!nset) continue;
    const gone = [...pset].filter((f) => !nset.has(f)).slice(0, 3);
    if (gone.length) dropped.push({ sym, fields: gone });
  }
  if (!dropped.length) return '';
  const targets = dropped.slice(0, 3);
  try {
    const syms = targets.map((t) => t.sym);
    const args = ['-l', '--null', '-F', ...(syms.some((s) => s.includes('$')) ? [] : ['-w']), '--max-filesize=512K',
      '-g', `*{${[...RADAR_EXT].join(',')}}`, '-g', '!node_modules', '-g', '!dist', '-g', '!build', ...syms.flatMap((s) => ['-e', s]), '.'];
    const res = await runRipgrep(args, cwd, AbortSignal.timeout(800));
    const files = res.stdout.split('\0').filter(Boolean);
    const lines: string[] = [];
    for (const fileHit of files) {
      const abs = path.resolve(cwd, fileHit);
      const rel = path.relative(cwd, abs).split(path.sep).join('/');
      if (rel === relSelf || opts?.excludeAbs?.has(normalizeForCompare(abs))) continue;
      const buf = await fs.readFile(abs).catch(() => undefined);
      if (!buf) continue;
      const text = decodeFile(buf).text;
      const codeLines = stripNonCodeKeepLines(text, path.extname(rel).toLowerCase()).split('\n');
      for (const t of targets) {
        if (!new RegExp(`(?<![\\w$])${escapeIdentRe(t.sym)}(?![\\w$])`).test(text)) continue;
        for (const field of t.fields) {
          const fre = new RegExp(`(?:\\.\\s*${escapeIdentRe(field)}(?![\\w$])|(?<![\\w$])${escapeIdentRe(field)}\\s*:)`);
          for (let i = 0; i < codeLines.length; i++) {
            if (fre.test(codeLines[i]) && lines.length < 5) {
              lines.push(`  \`${t.sym}.${field}\`: ${rel}:${i + 1}`);
              break;
            }
          }
        }
      }
      if (lines.length >= 5) break;
    }
    return lines.length ? `\n\nContract-field ripple — removed/renamed property still used in callers:\n${lines.join('\n')}` : '';
  } catch {
    return '';
  }
}

export async function checkBrokenReferences(cwd: string, absFile: string, beforeText: string, afterText: string, opts?: RadarOptions): Promise<string> {
  const ext = path.extname(absFile).toLowerCase();
  if (!beforeText || !RADAR_EXT.has(ext)) return '';
  const relSelf = path.relative(cwd, absFile).split(path.sep).join('/');
  const localOrphaned = checkOrphanedImports(relSelf, ext, beforeText, afterText);
  const prev = opts?.isUnread ? extractExportContracts(beforeText, ext) : undefined;
  const next = prev?.size ? extractExportContracts(afterText, ext) : undefined;
  const reported = new Set<string>();
  const arityMismatch = await checkSignatureArityMismatch(cwd, absFile, relSelf, ext, beforeText, afterText, reported, prev, next);
  const fieldRipple = await checkContractFieldRipple(cwd, absFile, relSelf, ext, beforeText, afterText, opts);
  const after = extractPublicSymbols(afterText, ext);
  const removed = [...extractPublicSymbols(beforeText, ext)].filter(s => !after.has(s) && s.length >= 3 && !GENERIC_PUBLIC_IGNORE.has(s)).slice(0, 4);
  let notes = localOrphaned + arityMismatch + fieldRipple;
  try {
    if (opts?.isUnread && prev && next) {
      const changed = [...prev].filter(([sym, c]) => sym.length >= 3 && !GENERIC_PUBLIC_IGNORE.has(sym) && !reported.has(sym) &&
        !removed.includes(sym) && next.has(sym) && hasBreakingOrSemanticContractChange(c, next.get(sym)!)).slice(0, 4).map(([sym]) => sym);
      if (changed.length) notes += await unreadReferences(cwd, relSelf, changed, opts);
    }
    if (!removed.length) return notes;
    const warm = new Set(peekWarmImporters(cwd, relSelf, removed));
    // A warm index may miss edits just made in this turn; only current disk hits count.
    const wordFlag = removed.some((s) => s.includes('$')) ? [] : ['-w'];
    const args = ['-n', '--no-heading', '--color', 'never', '-F', ...wordFlag, '--max-columns=300', '--max-filesize=512K', '-g', '!.git', '-g', '!node_modules', '-g', '!dist', '-g', '!build', ...removed.flatMap(s => ['-e', s]), '.'];
    const res = await runRipgrep(args, cwd, AbortSignal.timeout(800));
    const searches = removed.map(sym => ({ sym, re: new RegExp(`(?<![\\w$])${sym.replace(/\$/g, '\\$')}(?![\\w$])`), sites: [] as { file: string; line: number }[] }));
    for (const row of res.stdout.split(/\r?\n/)) {
      const m = /^(.+?):(\d+):(.*)$/.exec(row);
      if (!m || /^\s*(?:\/\/|#|\*|\/\*)/.test(m[3])) continue;
      const absHit = path.resolve(cwd, m[1]);
      if (!path.relative(absFile, absHit)) continue;
      const file = path.relative(cwd, absHit).split(path.sep).join('/');
      for (const { re, sites } of searches) if (re.test(m[3])) sites.push({ file, line: Number(m[2]) });
    }
    const lines: string[] = [];
    for (const { sym, sites } of searches) {
      if (!sites.length) continue;
      sites.sort((a, b) => Number(warm.has(b.file)) - Number(warm.has(a.file)) || a.file.localeCompare(b.file) || a.line - b.line);
      lines.push(`  \`${sym}\`: ${sites.slice(0, 4).map(s => `${s.file}:${s.line}`).join(', ')}${sites.length > 4 ? ` (+${sites.length - 4} more)` : ''}`);
    }
    return notes + (lines.length ? `\n\nBroken-reference check — removed/renamed exports still referenced in workspace:\n${lines.join('\n')}` : '');
  } catch (e) {
    debug('diagnostics', `could not check references for ${absFile}`, String(e));
    return notes;
  }
}

function lineAt(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

export async function findBrokenHtmlAssets(
  cwd: string,
  turnFiles: readonly string[],
): Promise<{ htmlFile: string; missing: string[] }[]> {
  const root = path.resolve(cwd);
  const results: { htmlFile: string; missing: string[] }[] = [];
  const seenHtml = new Set<string>();
  for (const f of turnFiles) {
    const abs = path.resolve(root, f);
    const key = normalizeForCompare(abs);
    if (seenHtml.has(key) || !/\.html?$/i.test(abs) || !abs.startsWith(root)) continue;
    seenHtml.add(key);
    const buf = await fs.readFile(abs).catch(() => undefined);
    if (!buf) continue;
    const raw = decodeFile(buf).text;
    const stripped = raw
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
      .replace(/<template\b[^>]*>[\s\S]*?<\/template>/gi, ' ')
      .replace(/<script\b([^>]*)>[\s\S]*?<\/script>/gi, '<script$1></script>');
    const dir = path.dirname(abs);
    const missing: string[] = [];
    const tagRe = /<(link|script|img|source|audio|video|iframe)\b([^>]*)>/gi;
    let m: RegExpExecArray | null;
    while ((m = tagRe.exec(stripped)) !== null) {
      const tag = m[1].toLowerCase();
      const attrs = m[2];
      if (tag === 'link') {
        const rel = /\brel\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
        const relVal = (rel?.[1] ?? rel?.[2] ?? '').toLowerCase();
        if (relVal && !/\b(?:stylesheet|icon|preload|modulepreload)\b/.test(relVal)) continue;
      }
      const attr = tag === 'link' ? 'href' : 'src';
      const refMatch = new RegExp(`\\b${attr}\\s*=\\s*(?:"([^"]+)"|'([^']+)')`, 'i').exec(attrs);
      const refRaw = (refMatch?.[1] ?? refMatch?.[2] ?? '').trim();
      if (!refRaw || /^\/?__favilla\//i.test(refRaw) || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#|\?|\$\{|\{\{|<%|%[A-Z_]+%)/i.test(refRaw)) continue;
      const cleanRef = decodeURIComponent(refRaw.split(/[?#]/)[0]).trim();
      if (!cleanRef || /^\/?__favilla\//i.test(cleanRef) || !/\.[a-z0-9]{1,8}$/i.test(cleanRef)) continue;
      const candidates = cleanRef.startsWith('/')
        ? [path.resolve(root, cleanRef.slice(1)), path.resolve(root, 'public', cleanRef.slice(1)), path.resolve(dir, cleanRef.slice(1))]
        : [path.resolve(dir, cleanRef)];
      let ok = false;
      for (const cand of candidates) {
        const st = await fs.stat(cand).catch(() => undefined);
        if (st?.isFile() && st.size > 0) {
          ok = true;
          break;
        }
      }
      if (!ok && !missing.includes(cleanRef) && missing.length < 6) missing.push(cleanRef);
    }
    if (missing.length) {
      results.push({ htmlFile: path.relative(root, abs).split(path.sep).join('/'), missing });
    }
  }
  return results;
}

export function formatDiagnostics(file: string, errors: string[]): string {
  if (!errors.length) return '';
  const syntax: string[] = [];
  const hazards: string[] = [];
  for (const e of errors) {
    if (e.startsWith('[hazard] ')) hazards.push(e.slice('[hazard] '.length));
    else syntax.push(e);
  }
  let out = '';
  if (syntax.length) {
    out += `\n\nSyntax errors in ${file} after this change:\n${syntax.map((e) => `  ${e}`).join('\n')}\nFix them before moving on.`;
  }
  if (hazards.length) {
    out += `\n\nSemantic hazards in ${file} after this change:\n${hazards.map((e) => `  ${e}`).join('\n')}\nVerify this is intentional before moving on.`;
  }
  return out;
}
