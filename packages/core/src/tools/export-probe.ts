import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { displayPath, isInside, isWindows, normalizeForCompare } from '../util/paths';
import { decodeFile, isProbablyBinary, oneLine } from '../util/text';

const PROBE_TIMEOUT_MS = 950;
const MAX_MODULES = 4;
const MAX_FINDINGS = 4;

export interface ExportContract {
  kind: 'fn' | 'type';
  params?: string[];
  trailingOptionalCount?: number;
  returnType?: string;
  rawNormalized: string;
}

// Keep literal types as single tokens (including their whitespace); punctuation inside
// strings and comments must never close a parameter list or start another declaration.
function contractTokens(src: string, ext: string) {
  const tokens: string[] = [], offsets: number[] = [];
  const js = /^\.[cm]?[jt]sx?$/.test(ext);
  const regexLiteral = /\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\[\n])+\/[a-z]*/gy;
  const lexer = /\s+|\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|#[^\n]*|'''[\s\S]*?(?:'''|$)|"""[\s\S]*?(?:"""|$)|'(?:\\[\s\S]|[^'\\\n])*'|"(?:\\[\s\S]|[^"\\])*"|`(?:\\[\s\S]|[^`\\])*`|[\w$]+|=>|->|\.\.\.|[^\s]/gy;
  for (let i = 0; i < src.length;) {
    lexer.lastIndex = i;
    let value = lexer.exec(src)![0];
    if (js && value === '/' && /^(?:|[=(\[:,!;]|=>|return|case)$/.test(tokens.at(-1) ?? '')) {
      regexLiteral.lastIndex = i;
      value = regexLiteral.exec(src)?.[0] ?? value;
    }
    if ((ext !== '.py' && value.startsWith('#')) || (ext === '.py' && value.startsWith('//'))) value = value[0];
    if (ext === '.rs' && value.startsWith("'") && !/^'(?:\\.|[^'])'$/.test(value)) value = "'";
    if (!/^\s/.test(value) && !(ext === '.py' ? value.startsWith('#') : /^\/[/*]/.test(value))) {
      tokens.push(value);
      offsets.push(i);
    }
    i += value.length;
  }
  return { tokens, offsets };
}

export function extractExportContracts(text: string, ext: string): Map<string, ExportContract> {
  const out = new Map<string, ExportContract>();
  const js = /^\.[cm]?[jt]sx?$/.test(ext);
  if (!js && !['.py', '.go', '.rs'].includes(ext)) return out;
  const { tokens: t, offsets } = contractTokens(text, ext);
  const seen = new Set<string>();
  const record = (name: string, c: ExportContract) => {
    if (seen.has(name)) out.delete(name); // Overloads cannot be described by one signature.
    else out.set(name, c);
    seen.add(name);
  };
  const pairs = new Map(Object.entries({ '(': ')', '[': ']', '{': '}', '<': '>' }));
  const groupEnd = (at: number): number => {
    const end = pairs.get(t[at]);
    let depth = 1, i = at + 1;
    for (; i < t.length && depth; i++) {
      if (t[i] === end) depth--;
      else if (t[i] === t[at]) depth++;
    }
    return depth ? -1 : i;
  };
  const norm = (a: number, b: number) => t.slice(a, b).join(' ');
  const newline = (i: number) => i > 0 && text.slice(offsets[i - 1] + t[i - 1].length, offsets[i]).includes('\n');
  // Stop at a top-level delimiter, stepping over balanced nested types and expressions.
  const until = (i: number, stops: string[], lineEnd = false, limit = t.length) => {
    const start = i;
    while (i < limit && !stops.includes(t[i]) && !(lineEnd && i > start && newline(i))) {
      const end = pairs.has(t[i]) ? groupEnd(i) : -1;
      i = end > i && end <= limit ? end : i + 1;
    }
    return i;
  };
  for (let at = 0; at < t.length; at++) {
    let i = at;
    if (js || ext === '.rs') {
      if (t[i++] !== (js ? 'export' : 'pub')) continue;
    } else if (offsets[i] !== 0 && text[offsets[i] - 1] !== '\n') continue;
    if (t[i] === 'async') i++;
    const kind = t[i++], name = t[i++];
    if (!name || !/^[A-Za-z_$][\w$]*$/.test(name)) continue;
    if (ext === '.py' && /^(?:_|test_)/.test(name) || ext === '.go' && !/^[A-Z]/.test(name)) continue;
    const header = i;
    if (t[i] === '<' || (ext === '.go' && t[i] === '[')) i = groupEnd(i);
    if (i < 0) continue;
    if (js && kind === 'type' && t[i] === '=') {
      let end = until(i + 1, [';'], true);
      while (end < t.length && t[end] !== ';' &&
          (['|', '&'].includes(t[end]) || ['|', '&'].includes(t[end - 1]))) end = until(end, [';'], true);
      record(name, { kind: 'type', rawNormalized: norm(header, end) });
      continue;
    }
    if (js && kind === 'interface' || ext === '.go' && kind === 'type' && ['struct', 'interface'].includes(t[i]) ||
        ext === '.rs' && ['struct', 'enum', 'trait'].includes(kind)) {
      const open = until(i, ['{', ';', '(']);
      const end = t[open] === ';' ? open + 1 : groupEnd(open);
      if (end > open) record(name, { kind: 'type', rawNormalized: `${kind} ${norm(header, end)}` });
      continue;
    }
    const arrow = js && (kind === 'const' || kind === 'let');
    if (arrow) {
      if (t[i] === ':') {
        i = until(i, ['=', ';']);
      }
      if (t[i++] !== '=') continue;
      if (t[i] === 'async') i++;
      if (t[i] === '<') i = groupEnd(i);
    } else if (kind !== (js ? 'function' : ext === '.py' ? 'def' : ext === '.go' ? 'func' : 'fn')) continue;
    if (t[i] !== '(') continue;
    const close = groupEnd(i) - 1;
    if (close <= i) continue;
    const params: string[] = [];
    let trailingOptionalCount = 0;
    for (let p = i + 1; p < close;) {
      const comma = until(p, [','], false, close);
      const eq = until(p, ['='], false, comma);
      const param = norm(p, eq) + (eq < comma ? ' =' : '');
      params.push(param);
      const optional = eq < comma || /^(?:[\w$]+|\{.*\}|\[.*\]) \?/.test(param) ||
        (ext === '.py' ? param.startsWith('*') : ext === '.go' ? param.includes('...') : param.startsWith('...'));
      trailingOptionalCount = optional ? trailingOptionalCount + 1 : 0;
      p = comma + 1;
    }
    let r = close + 1, end = r;
    if (ext === '.go') end = until(r, ['{', ';'], true);
    else if (t[r] === (js ? ':' : '->')) {
      r++;
      // An object literal type can itself start with the function-body delimiter.
      const afterObject = js && t[r] === '{' ? groupEnd(r) : r;
      if (afterObject < 0) continue;
      end = until(afterObject, js ? (arrow ? ['=>', ';'] : ['{', ';']) : [ext === '.py' ? ':' : '{']);
    }
    if (arrow && t[end] !== '=>') continue;
    const returnType = norm(r, end);
    record(name, { kind: 'fn', params, trailingOptionalCount, returnType,
      rawNormalized: JSON.stringify([norm(header, i), params, returnType]) });
    at = close;
  }
  return out;
}

export function hasBreakingOrSemanticContractChange(prev: ExportContract, next: ExportContract): boolean {
  if (prev.rawNormalized === next.rawNormalized) return false;
  const a = prev.params, b = next.params;
  return !(prev.kind === 'fn' && next.kind === 'fn' && a && b && b.length > a.length &&
    b.length - a.length <= (next.trailingOptionalCount ?? 0) && a.every((p, i) => p === b[i]) &&
    prev.returnType === next.returnType);
}

const SIDE_EFFECT_EXPORT_RE =
  /^(?:write|save|delete|remove|unlink|mkdir|rmdir|exec|spawn|fork|fetch|request|connect|listen|serve|start|stop|close|kill|exit|main|cli|run|init|setup|teardown|migrate|drop|send|post|put|patch|open|load|read|print|log)(?:$|[A-Z_])/i;

const JS_SYMMETRIC_PAIRS: readonly [string, string, 'object' | 'string' | 'any'][] = [
  ['flatten', 'unflatten', 'object'],
  ['encode', 'decode', 'string'],
  ['escape', 'unescape', 'string'],
  ['compress', 'decompress', 'string'],
  ['serialize', 'deserialize', 'any'],
  ['stringify', 'parse', 'any'],
  ['pack', 'unpack', 'any'],
];

const PY_SYMMETRIC_PAIRS: readonly [string, string, 'object' | 'string' | 'any'][] = [
  ['flatten', 'unflatten', 'object'],
  ['encode', 'decode', 'string'],
  ['escape', 'unescape', 'string'],
  ['serialize', 'deserialize', 'any'],
  ['dumps', 'loads', 'any'],
  ['pack', 'unpack', 'any'],
];

function isTestPath(relForward: string): boolean {
  return (
    /(?:^|\/)(?:test|tests|__tests__|spec|specs|fixtures)(?:\/|$)/i.test(relForward) ||
    /(?:^test_.*\.py$|_test\.py$|_test\.go$|\.(?:test|spec)\.[cm]?[jt]sx?$)/i.test(path.posix.basename(relForward))
  );
}

function hasTopLevelSideEffectsJs(src: string): boolean {
  return /\b(?:createServer|listen|process\.exit|child_process|spawnSync|execSync)\s*\(/.test(src);
}

function hasTopLevelSideEffectsPy(src: string): boolean {
  for (const line of src.split(/\r?\n/)) {
    if (!line || /^\s/.test(line) || /^\s*#/.test(line)) continue;
    if (/^(?:import|from|def|async\s+def|class|@\w|[A-Z_][A-Z0-9_]*\s*=|__all__\s*=|if\s+__name__\s*==)/.test(line)) {
      continue;
    }
    if (/\b(?:open|subprocess|socket|urlopen|ArgumentParser|sys\.exit|os\.remove|shutil\.rmtree)\s*\(/.test(line)) {
      return true;
    }
  }
  return false;
}

export function extractJsExports(src: string): string[] {
  const names = new Set<string>();
  for (const m of src.matchAll(/\bexport\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/g)) {
    if (!SIDE_EFFECT_EXPORT_RE.test(m[1])) names.add(m[1]);
  }
  for (const m of src.matchAll(/\bexport\s+(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/g)) {
    if (!SIDE_EFFECT_EXPORT_RE.test(m[1])) names.add(m[1]);
  }
  for (const m of src.matchAll(/\bexport\s*\{([^}]+)\}/g)) {
    for (const part of m[1].split(',')) {
      const alias = part.trim().split(/\s+as\s+/).pop()?.trim();
      if (alias && /^[A-Za-z_$][\w$]*$/.test(alias) && !SIDE_EFFECT_EXPORT_RE.test(alias)) names.add(alias);
    }
  }
  return [...names].slice(0, 12);
}

export function extractPyExports(src: string): string[] {
  const names: string[] = [];
  for (const m of src.matchAll(/^def\s+([A-Za-z_]\w*)\s*\(/gm)) {
    const fn = m[1];
    if (fn.startsWith('_') || SIDE_EFFECT_EXPORT_RE.test(fn)) continue;
    names.push(fn);
  }
  return [...new Set(names)].slice(0, 12);
}

function findPairs(
  exportsList: string[],
  table: readonly [string, string, 'object' | 'string' | 'any'][],
): [string, string, 'object' | 'string' | 'any'][] {
  const set = new Set(exportsList);
  const found: [string, string, 'object' | 'string' | 'any'][] = [];
  for (const [a, b, domain] of table) {
    if (set.has(a) && set.has(b)) found.push([a, b, domain]);
  }
  for (const name of exportsList) {
    if (name.startsWith('to') && name.length > 2 && /^to[A-Z_]/.test(name)) {
      const inv = name.startsWith('to_') ? `from_${name.slice(3)}` : `from${name.slice(2)}`;
      if (set.has(inv)) found.push([name, inv, 'any']);
    }
  }
  return found.slice(0, 4);
}

function execProbe(
  bin: string,
  args: string[],
  cwd: string,
  signal: AbortSignal,
  env?: NodeJS.ProcessEnv,
): Promise<string> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve('');
    const child = execFile(
      bin,
      args,
      {
        cwd,
        timeout: PROBE_TIMEOUT_MS,
        maxBuffer: 256 * 1024,
        windowsHide: true,
        env: { ...process.env, ...env, CI: '1', NO_COLOR: '1' },
      },
      (_err, stdout) => resolve(typeof stdout === 'string' ? stdout : ''),
    );
    const onAbort = () => {
      try {
        child.kill();
      } catch {}
      resolve('');
    };
    signal.addEventListener('abort', onAbort, { once: true });
    child.on('close', () => signal.removeEventListener('abort', onAbort));
  });
}

const JS_RUNNER = `
import assert from 'node:assert/strict';
const targets = JSON.parse(process.argv[1]);
const findings = [];
for (const t of targets) {
  if (findings.length >= 4) break;
  let mod;
  try { mod = await import(t.url); } catch { continue; }
  for (const [fwdName, invName, domain] of t.pairs) {
    const fwd = mod[fwdName], inv = mod[invName];
    if (typeof fwd !== 'function' || typeof inv !== 'function') continue;
    if (fwd.constructor.name === 'AsyncFunction' || inv.constructor.name === 'AsyncFunction') continue;
    const objSamples = [
      [{}, '{}'],
      [{ a: 1, b: 'two', c: true }, '{ a: 1, b: "two", c: true }'],
      [{ a: {} }, '{ a: {} }'],
      [{ a: [] }, '{ a: [] }'],
      [{ a: { b: 2 }, empty: {} }, '{ a: { b: 2 }, empty: {} }'],
      [{ 'a.b': 1, 'x=y': 'z' }, '{ "a.b": 1, "x=y": "z" }'],
    ];
    const strSamples = [
      ['', '""'],
      ['a+b%20c=1&d=2', '"a+b%20c=1&d=2"'],
      ['café 🚀', '"café 🚀"'],
    ];
    const samples = domain === 'object' ? objSamples : domain === 'string' ? strSamples : [...objSamples, ...strSamples];
    for (const [val, label] of samples) {
      let encoded;
      try { encoded = fwd(structuredClone(val)); } catch { continue; }
      if (encoded === undefined || encoded === null || (typeof encoded === 'number' && Number.isNaN(encoded))) continue;
      try {
        const back = inv(encoded);
        assert.deepStrictEqual(back, val);
      } catch (e) {
        findings.push(t.rel + ': round-trip mismatch ' + invName + '(' + fwdName + '(' + label + ')) -> ' + JSON.stringify( (() => { try { return inv(encoded); } catch (err) { return String(err?.message || err); } })() ) + ' (expected ' + label + ')');
        break;
      }
    }
  }
  for (const fnName of t.exports) {
    if (findings.length >= 4) break;
    const fn = mod[fnName];
    if (typeof fn !== 'function' || fn.constructor.name === 'AsyncFunction') continue;
    for (const [tpl, ctxLabel, ctxObj] of [
      ['Hi {toString}', '{}', {}],
      ['Hi {{toString}}', '{}', {}],
      ['Hi {constructor}', '{}', {}],
    ]) {
      try {
        const res = fn(tpl, ctxObj);
        if (typeof res === 'string' && res.includes('[native code]')) {
          findings.push(t.rel + ': ' + fnName + '(' + JSON.stringify(tpl) + ', ' + ctxLabel + ') leaked Object.prototype ("[native code]"); guard lookups with Object.hasOwn(obj, key)');
          break;
        }
      } catch {}
    }
    if (fn.length === 1) {
      try {
        fn(Object.create(null));
      } catch (e) {
        const msg = String(e?.message || e);
        if (/hasOwnProperty is not a function/i.test(msg)) {
          findings.push(t.rel + ': ' + fnName + '(Object.create(null)) threw TypeError (' + msg + '); use Object.hasOwn(obj, key)');
        }
      }
    }
  }
}
if (findings.length) process.stdout.write(JSON.stringify(findings));
`;

const PY_RUNNER = `
import importlib.util, json, sys, copy
targets = json.loads(sys.argv[1])
findings = []
for t in targets:
    if len(findings) >= 4:
        break
    try:
        spec = importlib.util.spec_from_file_location("_probe_mod", t["abs"])
        if not spec or not spec.loader:
            continue
        mod = importlib.util.module_from_spec(spec)
        sys.modules["_probe_mod"] = mod
        spec.loader.exec_module(mod)
    except Exception:
        continue
    for fwd_name, inv_name, domain in t["pairs"]:
        fwd = getattr(mod, fwd_name, None)
        inv = getattr(mod, inv_name, None)
        if not callable(fwd) or not callable(inv):
            continue
        obj_s = [({}, "{}"), ({"a": 1, "b": "two"}, '{"a": 1, "b": "two"}'), ({"a": {}}, '{"a": {}}'), ({"a.b": 1, "x=y": "z"}, '{"a.b": 1, "x=y": "z"}')]
        str_s = [("", '""'), ("a+b%20c=1", '"a+b%20c=1"')]
        samples = obj_s if domain == "object" else (str_s if domain == "string" else obj_s + str_s)
        for val, label in samples:
            try:
                enc = fwd(copy.deepcopy(val))
            except Exception:
                continue
            if enc is None:
                continue
            try:
                back = inv(enc)
                if back != val or type(back) is not type(val):
                    findings.append(f"{t['rel']}: round-trip mismatch {inv_name}({fwd_name}({label})) -> {back!r} (expected {label})")
                    break
            except Exception as e:
                findings.append(f"{t['rel']}: round-trip crash {inv_name}({fwd_name}({label})) raised {type(e).__name__}: {e}")
                break
if findings:
    sys.stdout.write(json.dumps(findings))
`;

/**
 * Fast (`< 950ms`), zero-LLM deterministic pre-finish probe over newly modified JS/TS/Python modules:
 * checks symmetric export round-trip invariants (`unflatten(flatten({ a: {} }))`, `decode(encode(...))`) and
 * `Object.prototype` collision / null-prototype hazards. Silent (`""`) when clean.
 */
export async function runAdversarialExportProbe(opts: {
  cwd: string;
  changedFiles: string[];
  scratchPath?: string;
  childEnv?: NodeJS.ProcessEnv;
  signal: AbortSignal;
}): Promise<string> {
  if (process.env.FAVILLA_EXPORT_PROBE === '0' || !opts.changedFiles.length || opts.signal.aborted) return '';
  const scratchNorm = opts.scratchPath ? normalizeForCompare(opts.scratchPath) : '';

  const jsTargets: { abs: string; rel: string; url: string; exports: string[]; pairs: [string, string, 'object' | 'string' | 'any'][] }[] = [];
  const pyTargets: { abs: string; rel: string; exports: string[]; pairs: [string, string, 'object' | 'string' | 'any'][] }[] = [];

  for (const raw of [...new Set(opts.changedFiles)]) {
    if (jsTargets.length + pyTargets.length >= MAX_MODULES) break;
    const abs = path.resolve(opts.cwd, raw);
    if (!isInside(opts.cwd, abs)) continue;
    if (scratchNorm && normalizeForCompare(abs).startsWith(scratchNorm)) continue;
    const rel = displayPath(opts.cwd, abs).replace(/\\/g, '/');
    if (isTestPath(rel)) continue;
    const ext = path.extname(abs).toLowerCase();
    if (!['.js', '.mjs', '.cjs', '.ts', '.mts', '.py'].includes(ext)) continue;

    let buf: Buffer;
    try {
      const st = fs.statSync(abs);
      if (!st.isFile() || st.size > 256 * 1024) continue;
      buf = fs.readFileSync(abs);
    } catch {
      continue;
    }
    if (isProbablyBinary(buf)) continue;
    const src = decodeFile(buf).text;

    if (ext === '.py') {
      if (hasTopLevelSideEffectsPy(src)) continue;
      const exps = extractPyExports(src);
      const pairs = findPairs(exps, PY_SYMMETRIC_PAIRS);
      if (pairs.length) pyTargets.push({ abs, rel, exports: exps, pairs });
    } else {
      if (hasTopLevelSideEffectsJs(src)) continue;
      const exps = extractJsExports(src);
      if (!exps.length) continue;
      const pairs = findPairs(exps, JS_SYMMETRIC_PAIRS);
      jsTargets.push({ abs, rel, url: pathToFileURL(abs).href, exports: exps, pairs });
    }
  }

  if (!jsTargets.length && !pyTargets.length) return '';

  const findings: string[] = [];
  const runs: Promise<void>[] = [];

  if (jsTargets.length) {
    runs.push(
      execProbe(process.execPath, ['--input-type=module', '-e', JS_RUNNER, JSON.stringify(jsTargets)], opts.cwd, opts.signal, opts.childEnv).then(
        (out) => {
          if (!out.trim()) return;
          try {
            const parsed = JSON.parse(out);
            if (Array.isArray(parsed)) findings.push(...parsed.map((s) => oneLine(String(s), 260)));
          } catch {}
        },
      ),
    );
  }

  if (pyTargets.length) {
    const pyBin = isWindows ? 'python' : 'python3';
    runs.push(
      execProbe(pyBin, ['-I', '-c', PY_RUNNER, JSON.stringify(pyTargets)], opts.cwd, opts.signal, opts.childEnv).then(
        (out) => {
          if (!out.trim()) return;
          try {
            const parsed = JSON.parse(out);
            if (Array.isArray(parsed)) findings.push(...parsed.map((s) => oneLine(String(s), 260)));
          } catch {}
        },
      ),
    );
  }

  await Promise.all(runs);
  const unique = [...new Set(findings)].slice(0, MAX_FINDINGS);
  if (!unique.length) return '';
  return `[adversarial-probe] Pre-finish boundary & round-trip probe caught edge-case bug(s) in your modified exports:\n${unique.map((f) => `- ${f}`).join('\n')}\nFix these edge cases and re-verify before finishing.`;
}
