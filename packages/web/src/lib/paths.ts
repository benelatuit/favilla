/**
 * Paths as a step's line shows them. The file's name comes first with its line range after it, then a short, faint
 * stub of the folder it is in: the folder from the project's top for a file in the project, and for any other the
 * place it is in (../ for one beside the project, ~ for one in the home folder, / for the rest, never the drive) with
 * its last folder. A read of four files in another worktree had filled the line with the whole folder four times over
 * (2026-11-18). The whole path stays on the element, for the hover tip, the right-click menu and Copy path.
 */

/** A path's root ("C:/", "//host/share/", "/" or none) and its parts, with "." and ".." worked out. */
export interface PathParts {
  root: string;
  parts: string[];
  /** A drive or a share: compared without case. */
  windows: boolean;
}

export function pathParts(p: string): PathParts {
  const m = /^(?:([a-zA-Z]):\/?|(\/\/[^/]+\/[^/]+)\/?|(\/))?(.*)$/s.exec(p.trim().replace(/\\/g, '/'))!;
  const root = m[1] ? `${m[1].toUpperCase()}:/` : m[2] ? `${m[2]}/` : m[3] ? '/' : '';
  const parts: string[] = [];
  for (const seg of m[4].split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..' && parts.length && parts[parts.length - 1] !== '..') parts.pop();
    else if (seg !== '..' || !root) parts.push(seg);
  }
  return { root, parts, windows: !!(m[1] || m[2]) };
}

export const isAbsolutePath = (p: string) => /^([a-zA-Z]:[\\/]|[\\/])/.test(p.trim());

/** `inner` is `outer` or inside it. */
function within(inner: PathParts, outer: PathParts): boolean {
  const same = inner.windows || outer.windows ? (a: string, b: string) => a.toLowerCase() === b.toLowerCase() : (a: string, b: string) => a === b;
  return !!outer.root && same(inner.root, outer.root) && outer.parts.length <= inner.parts.length && outer.parts.every((x, i) => same(x, inner.parts[i]));
}

/** The home folder: the one the server names, else one a path shows by its shape (C:/Users/<name>, /home/<name>). */
function homeOf(p: PathParts, home: PathParts | null): PathParts | null {
  if (home) return home;
  const [a, b] = p.parts;
  if (p.windows && a?.toLowerCase() === 'users' && b) return { ...p, parts: [a, b] };
  if (p.root === '/' && (a === 'home' || a === 'Users') && b) return { ...p, parts: [a, b] };
  if (p.root === '/' && a === 'root') return { ...p, parts: [a] };
  return null;
}

const withHome = (p: string, home?: string) => (home && /^~(?=[\\/]|$)/.test(p) ? home + p.slice(1) : p);

/** A file's folders in the project: the last two, marked when there were more. */
const tail = (folders: string[]) => (folders.length <= 2 ? folders.join('/') : `…/${folders.slice(-2).join('/')}`);
/** A place outside the project: its first folder, which says where it is, and its last. */
const ends = (folders: string[]) => (folders.length <= 2 ? folders.join('/') : `${folders[0]}/…/${folders[folders.length - 1]}`);

/**
 * The absolute path of a file a step names, as the menu opens it: the session's folder in front of a relative one,
 * "." and ".." worked out, in the separators of the session's folder when both are Windows paths.
 */
export function fullPath(cwd: string, given: string, home?: string): string {
  const p = withHome(given.trim(), home);
  if (!isAbsolutePath(p) && !cwd) return p;
  return joined(pathParts(isAbsolutePath(p) ? p : `${cwd}/${p}`), cwd, p);
}

function joined(at: PathParts, cwd: string, p: string): string {
  const path = at.root + at.parts.join('/');
  return at.windows && (cwd ? cwd.includes('\\') : p.includes('\\')) ? path.replace(/\//g, '\\') : path;
}

export interface PlacedPath {
  /** The whole path: for data-path, the tip and Copy path. */
  full: string;
  /** The last part: a file's name, or a folder's. */
  name: string;
  /** Where it is, short and without the drive; "" for a file at the top of the project. */
  dir: string;
  /** The folder it is in, whole, to tell whether files share one. */
  parent: string;
  /** Inside the session's folder. */
  inProject: boolean;
  /** The whole path as a person reads it (cleanPath): for a tip, where the line does not say it all. */
  clean: string;
}

// Each run of steps that opens places the same paths again, so each is placed once. The places are shared: read only.
const placed = new Map<string, PlacedPath>();

/** Where a path is, in the words of a step's line. */
export function placePath(given: string, cwd: string, home?: string): PlacedPath {
  const key = `${cwd}\n${home ?? ''}\n${given}`;
  let at = placed.get(key);
  if (!at) {
    if (placed.size >= 4000) placed.clear();
    at = { ...place(given, cwd, home), clean: cleanPath(given, cwd, home) };
    placed.set(key, at);
  }
  return at;
}

// The session's folder and the home folder, worked out once for all the paths placed from them.
let roots = { cwd: '', home: '', project: null as PathParts | null, home_: null as PathParts | null };

function place(given: string, cwd: string, home?: string): Omit<PlacedPath, 'clean'> {
  if (roots.cwd !== cwd || roots.home !== (home ?? '')) {
    roots = { cwd, home: home ?? '', project: cwd ? pathParts(cwd) : null, home_: home ? pathParts(home) : null };
  }
  const p = withHome(given.trim(), home);
  const relative = !isAbsolutePath(p);
  const at = pathParts(relative && cwd ? `${cwd}/${p}` : p);
  const full = relative && !cwd ? p : joined(at, cwd, p);
  const name = at.parts[at.parts.length - 1] ?? at.root;
  const folders = at.parts.slice(0, -1);
  const parent = at.windows ? (at.root + folders.join('/')).toLowerCase() : at.root + folders.join('/');
  const { project } = roots;
  if (!at.root) return { full, name, dir: tail(folders), parent, inProject: !folders.includes('..') };
  if (project && within(at, project)) return { full, name, dir: tail(folders.slice(project.parts.length)), parent, inProject: true };
  const home_ = homeOf(at, roots.home_);
  const inHome = !!home_ && within(at, home_);
  // Beside the project: the worktree next to it, said from here, unless that folder is the home folder itself.
  const beside = project && project.parts.length >= 2 ? { ...project, parts: project.parts.slice(0, -1) } : null;
  if (beside && within(at, beside) && !(inHome && beside.parts.length <= home_!.parts.length)) {
    return { full, name, dir: `../${ends(folders.slice(beside.parts.length))}`.replace(/\/$/, ''), parent, inProject: false };
  }
  if (inHome) return { full, name, dir: ['~', ends(folders.slice(home_!.parts.length))].filter(Boolean).join('/'), parent, inProject: false };
  const root = at.windows && at.root.startsWith('//') ? at.root : '/';
  return { full, name, dir: root + ends(folders), parent, inProject: false };
}

/** "file.ts:120-200" as its path and its range; "full" says nothing a reader needs, and a path without one has none. */
export function splitRange(spec: string): { path: string; range: string } {
  const m = /^(.+?):(?:(\d+(?:-\d+)?)|-(\d+)|full)$/.exec(spec.trim());
  if (!m) return { path: spec.trim(), range: '' };
  return { path: m[1], range: m[2] ? `:${m[2]}` : m[3] ? `:-${m[3]}` : '' };
}

/** A read's range from its offset and limit, in the "file:120-200" words the read tool takes. */
export function rangeOf(offset: unknown, limit: unknown): string {
  const start = typeof offset === 'number' && offset > 0 ? offset : 0;
  const lines = typeof limit === 'number' && limit > 0 ? limit : 0;
  if (start && lines) return `:${start}-${start + lines - 1}`;
  if (start) return `:${start}`;
  return lines ? `:1-${lines}` : '';
}

/** How many names a line shows before it counts the rest: all of three, else two and "+N". */
export function shownCount(total: number): number {
  return total <= 3 ? total : 2;
}

/**
 * A path's last part, the name its line gives it. A fold's head names every file its steps read each time it draws,
 * so the common path is read from its end, and only one that ends in "." or ".." or a drive is worked out in full.
 */
export function nameOf(p: string): string {
  const s = p.trim();
  let end = s.length;
  while (end > 1 && (s[end - 1] === '/' || s[end - 1] === '\\')) end--;
  const name = s.slice(Math.max(s.lastIndexOf('/', end - 1), s.lastIndexOf('\\', end - 1)) + 1, end);
  return name && name !== '.' && name !== '..' && !name.endsWith(':') ? name : (pathParts(s).parts.pop() ?? s);
}

/** Files by their names, for a line with no room for folders: "a.ts:1-80, b.ts, +3". */
export function namesText(files: readonly { path: string; range: string; at?: { name: string } }[]): string {
  const names = files.map((f) => (f.at?.name ?? nameOf(f.path)) + f.range);
  const n = shownCount(names.length);
  return [...names.slice(0, n), ...(names.length > n ? [`+${names.length - n}`] : [])].join(', ');
}

/** The longest a cleaned path stands; past it, its start and end stay and the middle gives way. */
export const CLEAN_PATH_MAX = 56;

/** A path cut to `max` characters: its first part (where it is) and as many of its last as fit, "…" between. */
function squeeze(p: string, max: number): string {
  if (p.length <= max) return p;
  const segs = p.split('/');
  // A root (`/`, `C:`) alone says nothing of where: the first folder after it stays with it.
  const lead = segs.length > 2 && (segs[0] === '' || /^[A-Za-z]:$/.test(segs[0])) ? 2 : 1;
  const head = segs.slice(0, lead).join('/');
  const kept: string[] = [];
  let room = max - head.length - 3;
  for (let i = segs.length - 1; i >= lead; i--) {
    if (segs[i].length + (kept.length ? 1 : 0) > room) break;
    room -= segs[i].length + (kept.length ? 1 : 0);
    kept.unshift(segs[i]);
  }
  if (kept.length) return `${head}/…/${kept.join('/')}`;
  // One name longer than the room: its start and its end, which usually holds the extension.
  const half = Math.floor((max - 1) / 2);
  return `${p.slice(0, half)}…${p.slice(p.length - (max - 1 - half))}`;
}

/**
 * A path as a person reads it, wherever the interface names one: forward slashes; inside the session's folder, from
 * there; a sub-agent's scratch folder (…/.favilla/projects/<project>/scratch/…) as scratch/…; a worktree
 * (…/.worktrees/<name>/…) as worktree:<name>/…; the home folder as ~; at most CLEAN_PATH_MAX characters.
 */
export function cleanPath(raw: string, cwd = '', home = '', max = CLEAN_PATH_MAX): string {
  const given = withHome(raw.trim(), home || undefined);
  if (!given) return '';
  const at = pathParts(isAbsolutePath(given) || !cwd ? given : `${cwd}/${given}`);
  if (!at.root) return squeeze(at.parts.join('/') || '.', max);
  const project = cwd ? pathParts(cwd) : null;
  if (project?.root && within(at, project)) return squeeze(at.parts.slice(project.parts.length).join('/') || '.', max);
  const low = at.parts.map((x) => x.toLowerCase());
  const scratch = low.findIndex((x, i) => x === '.favilla' && low[i + 1] === 'projects' && low[i + 3] === 'scratch');
  if (scratch >= 0) return squeeze(['scratch', ...at.parts.slice(scratch + 4)].join('/'), max);
  const tree = low.indexOf('.worktrees');
  if (tree >= 0 && at.parts[tree + 1]) return squeeze(`worktree:${[at.parts[tree + 1], ...at.parts.slice(tree + 2)].join('/')}`, max);
  const homeAt = homeOf(at, home ? pathParts(home) : null);
  if (homeAt && within(at, homeAt)) return squeeze(['~', ...at.parts.slice(homeAt.parts.length)].join('/'), max);
  return squeeze(at.root + at.parts.join('/'), max);
}

/**
 * The tip a path's line needs: its cleaned path when what the line shows (the name, and the folder when it is there)
 * does not already say it in full, as when the folder is cut short or left out. Undefined when the line says it all:
 * a tip that only repeats the line is noise.
 */
export function pathTip(at: Pick<PlacedPath, 'clean' | 'name'>, shownDir = ''): string | undefined {
  const shown = shownDir && !shownDir.includes('…') ? `${shownDir.replace(/\/$/, '')}/${at.name}` : shownDir ? '' : at.name;
  return at.clean && at.clean !== shown ? at.clean : undefined;
}
