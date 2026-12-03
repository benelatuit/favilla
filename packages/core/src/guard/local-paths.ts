import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Message } from '../types';
import { isInside, normalizeForCompare, readSelector, resolvePath } from '../util/paths';

const network = /^(?:\\\\|\/\/)[^\\/]+[\\/]/;
const same = (a: string, b: string) => normalizeForCompare(a) === normalizeForCompare(b);

/** Project the missing suffix onto the nearest existing ancestor. Broken links and unreadable prefixes fail closed. */
export function physicalPath(abs: string): string | null {
  if (network.test(abs)) return null;
  for (let at = abs; ; at = path.dirname(at)) {
    try { return path.resolve(fs.realpathSync.native(at), path.relative(at, abs)); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT' || path.dirname(at) === at) return null;
      try { if (fs.lstatSync(at, { throwIfNoEntry: false })) return null; }
      catch { return null; }
    }
  }
}

/** Keep the temp exception per target, including its physical destination. */
export function insideRoots(roots: string[], workspace: string, temp = false) {
  const physical = roots.map(r => physicalPath(r));
  const inTemp = (abs: string, ws: string, tmp: string) => isInside(tmp, abs) && !(isInside(tmp, ws) && isInside(path.dirname(ws), abs) && !isInside(ws, abs));
  const tmp = os.tmpdir(), realTmp = temp && physicalPath(tmp), realWs = temp && physicalPath(workspace);
  return (abs: string) => {
    if (network.test(abs)) return false;
    if (!roots.some(r => isInside(r, abs)) && !physical.some(r => r && isInside(r, abs)) && !(temp && inTemp(abs, workspace, tmp))) return false;
    const real = physicalPath(abs);
    return !!real && (physical.some(r => r && isInside(r, real)) || (!!realTmp && !!realWs && inTemp(real, realWs, realTmp)));
  };
}

const privateDirs = ['.ssh', '.gnupg', '.aws', '.azure', '.kube', '.config/gcloud', '.config/gh', '.docker', '.npmrc', '.pypirc', '.netrc', '.git-credentials', '.favilla', '.favilla-eval', '.codex', '.claude', '.agents',
  'AppData/Local/Google/Chrome/User Data', 'AppData/Local/Microsoft/Edge/User Data', 'AppData/Roaming/Mozilla/Firefox/Profiles',
  'Library/Application Support/Google/Chrome', 'Library/Application Support/Microsoft Edge', 'Library/Application Support/Firefox/Profiles',
  '.config/google-chrome', '.config/chromium', '.config/microsoft-edge', '.mozilla/firefox'];

const scratchWorkspace = /[\\/]\.favilla(?:-[\w-]+)?[\\/]projects[\\/][^\\/]+[\\/]scratch(?:[\\/]|$)/i;
const isHomeScratch = (home: string, dir: string) =>
  scratchWorkspace.test(dir) &&
  isInside(path.join(home, '.favilla', 'projects'), dir);

export function sensitivePathReason(raw: string, cwd: string, own: string[] = []): string | null {
  const abs = resolvePath(cwd, raw), home = os.homedir(), tmp = os.tmpdir();
  const effectiveOwn = [...own, ...(isHomeScratch(home, cwd) ? [cwd] : []), ...(isHomeScratch(home, tmp) ? [tmp] : [])];
  const privateAt = (p: string, h: string, exceptions: string[]) => !exceptions.some(r => isInside(r, p)) && privateDirs.some(d => isInside(path.join(h, d), p));
  if (!privateAt(abs, home, effectiveOwn)) {
    const real = physicalPath(abs), realHome = physicalPath(home) ?? home;
    // Translate home/drive aliases, but don't let a junction in an exception redefine a private store as scratch.
    if (!real || !privateAt(real, realHome, effectiveOwn.map(r => isInside(home, r) ? path.resolve(realHome, path.relative(home, r)) : r))) return null;
  }
  return `The path ${raw} targets private credentials or application state.`;
}

export function broadTarget(raw: string, cwd: string, workspace: string): boolean {
  const abs = resolvePath(cwd, raw);
  const broad = (p: string, ws: string) => !same(p, ws) && (same(p, path.parse(p).root) || same(p, os.homedir()) || same(p, resolvePath(cwd, '/Users')) || same(p, resolvePath(cwd, '/home')) || /^[a-z]:[\\/]Users$/i.test(p) || isInside(p, ws));
  if (!same(abs, workspace) && /^[a-z]:[\\/]?$/i.test(raw)) return true;
  if (broad(abs, workspace)) return true;
  const real = physicalPath(abs);
  return !!real && broad(real, physicalPath(workspace) ?? workspace);
}

/** Search roots expand bounded brace alternates, independently of the regex or filename filter. */
export function searchAlternates(raw: string): string[] | null {
  const todo = [raw], out: string[] = [];
  while (todo.length) {
    const s = todo.pop()!, m = /\{([^{}]*,[^{}]*)\}/.exec(s);
    if (!m) { out.push(s); continue; }
    const choices = m[1].split(',');
    if (out.length + todo.length + choices.length > 128) return null;
    for (const choice of choices.reverse()) todo.push(s.slice(0, m.index) + choice + s.slice(m.index + m[0].length));
  }
  return [...new Set(out)];
}

export function toolPaths(input: Record<string, unknown>, cwd: string, kind?: string): string[] {
  const named: unknown[] = [];
  for (const k of ['path', 'file_path', 'dir', 'root', 'workdir', 'cwd', 'file', 'target', 'from', 'to', 'out', 'cut', 'page', 'sound', 'saveTo']) {
    const v = input[k];
    if ((k === 'target' || k === 'page') && typeof v === 'string' && /^https?:\/\//i.test(v)) continue;
    named.push(v);
  }
  if (typeof input.path === 'string' && input.path.includes('{')) named.push(...(searchAlternates(input.path) ?? []));
  for (const k of ['files', 'attachments']) if (Array.isArray(input[k])) named.push(...input[k]);
  if (Array.isArray(input.paths)) for (const v of input.paths) if (typeof v === 'string') {
    // Literal names take precedence over selectors in the actual read tool.
    const base = readSelector(v).path;
    named.push(base);
    if (base !== v && !network.test(v) && fs.existsSync(resolvePath(cwd, v))) named.push(v);
  }
  const patchText = typeof input.patch === 'string' ? input.patch : typeof input.input === 'string' ? input.input : undefined;
  if (patchText) for (const m of patchText.matchAll(/^[^\S\r\n]*\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)) named.push(m[1]);
  const patternIsPath = kind !== 'grep' && kind !== 'search';
  const rgGlob = kind === 'grep' || kind === 'search';
  for (const [v, glob] of [[input.glob, true], [patternIsPath ? input.pattern : undefined, !input.regexp && !input.query]] as const) if (typeof v === 'string') {
    if (v !== input.glob && (/^\/\/\s/.test(v) || /(?<!\\)[|()]/.test(v))) continue;
    for (const rawChoice of searchAlternates(v) ?? [v]) {
      // In ripgrep (`search`/`grep`), leading `!` negates and leading `/` (not `//` UNC) anchors to the search root, not OS `/`.
      const p = glob && rgGlob ? rawChoice.replace(/^!+/, '').replace(/^\/(?!\/)/, '') : rawChoice;
      if (!p) continue;
      const rooted = /^(?:[a-z]:[\\/]|[~/]|\\\\|\.\.(?:[\\/]|$))|[\\/]\.\.[\\/]/i.test(p);
      if (!rooted && !(glob && /^[\w.@ -]+[\\/]/.test(p))) continue;
      // A recursive wildcard may consume zero directories. Also check the prefix that traversal starts in.
      named.push(p.replace(/([\\/])(?=[^\\/]*[*?\[]).*$/, '$1'));
      if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(p)) named.push(p.replace(/\*\*[\\/]/g, ''));
    }
  }
  return named.filter((v): v is string => typeof v === 'string' && !!v.trim()).map(v => v.trim());
}

export function outsideArgs(input: Record<string, unknown>, cwd: string, workspace: string, also: string[] = [], temp = false, kind?: string): string | null {
  const inside = insideRoots([workspace, ...also], workspace, temp);
  return toolPaths(input, cwd, kind).find(p => (process.platform !== 'win32' && /^(?:[a-z]:[\\/]|\\\\)/i.test(p)) || !inside(resolvePath(cwd, p))) ?? null;
}

/** A session grant can cover sibling files, but never turn a drive, home or private store into an approved root. */
export function outsideDirectory(raw: string, cwd: string, workspace: string): string | null {
  if (network.test(raw)) return null;
  const abs = physicalPath(resolvePath(cwd, raw));
  if (!abs) return null;
  try {
    const dir = fs.statSync(abs, { throwIfNoEntry: false })?.isDirectory() ? abs : path.dirname(abs);
    return broadTarget(dir, workspace, workspace) || sensitivePathReason(dir, workspace) ? null : dir;
  } catch { return null; } // An inaccessible or disappearing target contributes no reusable root.
}

export function userNamedRoots(messages: readonly Message[], cwd: string): string[] {
  const roots = new Set<string>();
  const explicit = /^(?:[a-z]:[\\/]|\.{2}[\\/]|~[\\/]|\/(?!\/))/i;
  const add = (raw: string) => {
    if (!explicit.test(raw) || network.test(raw) || /[*?{}]/.test(raw)) return;
    if (process.platform === 'win32' && /[\\/][a-z]:[\\/]/i.test(raw)) return;
    const abs = resolvePath(cwd, raw);
    if (!isInside(cwd, abs) && !broadTarget(raw, cwd, cwd) && !sensitivePathReason(abs, cwd)) roots.add(abs);
  };
  for (const m of messages) {
    const isDirectUser = m.role === 'user' && (!m.origin || m.origin === 'user') && !m.asSystem && !m.replay;
    const isMidTurnSteer = m.role === 'user' && m.origin === 'tool' && !m.asSystem && !m.replay;
    if (!isDirectUser && !isMidTurnSteer) continue;
    for (const p of m.parts) if (p.type === 'text') {
      const rawText = isDirectUser && !p.synthetic ? p.text : isMidTurnSteer && p.queueId && p.said ? p.said : null;
      if (!rawText) continue;
      const text = rawText.replace(/<harness-note\b[^>]*>[\s\S]*?(?:<\/harness-note>|$)/gi, ' ');
      for (const hit of text.matchAll(/(?:^|[\s(\[])(?:([`"'])([^\n]*?)\1|([^\s`"'<>()[\]]+))/g)) {
        if (hit[1]) { add(hit[2]); continue; }
        const token = hit[3], trimEnd = /[.,;:!?]+$/;
        // Don't reinterpret any part of a URL, network share or already recognized path as another root.
        if (explicit.test(token)) { add(token.replace(trimEnd, '')); continue; }
        if (/[a-z][a-z\d+.-]*:\/\/|[/\\]{2}/i.test(token)) continue;
        for (const embedded of token.matchAll(/(?:(?<![a-z\d_])[a-z]:|(?<![a-z\d_~\\/])~)[\\/][^\s`"'<>()[\]\u3000-\u303f\uff00-\uffef\u3400-\u9fff\uf900-\ufaff]+/gi)) {
          // An unquoted CJK filename after a separator doesn't name its parent directory.
          if (/[\\/]$/.test(embedded[0]) && /^[\u3400-\u9fff\uf900-\ufaff]/.test(token.slice(embedded.index + embedded[0].length))) continue;
          add(embedded[0].replace(trimEnd, ''));
        }
      }
    }
  }
  return [...roots];
}
