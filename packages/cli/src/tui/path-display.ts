import os from 'node:os';

/** Compare whole folder names; Windows paths can appear in a transcript on any OS. */
export function cleanCliPath(rawPath: string, cwd = process.cwd()): string {
  const file = rawPath.replace(/\\/g, '/');
  const windows = /^(?:[a-z]:\/|\/\/)/i.test(file);
  const key = (s: string) => windows ? s.toLowerCase() : s;
  const relative = (dir: string) => {
    const base = dir.replace(/\\/g, '/').replace(/\/+$/, '');
    if (!dir) return undefined;
    if (key(file) === key(base)) return '';
    if (key(file).startsWith(key(base) + '/')) return file.slice(base.length + 1);
  };
  const local = relative(cwd);
  if (local !== undefined) return local || '.';
  const home = relative(os.homedir());
  const scratch = /(?:^|\/)\.favilla\/projects\/[^/]+\/(scratch(?:\/.*)?$)/i.exec(home ?? file);
  if (scratch) return scratch[1];
  return home === undefined ? file : home ? `~/${home}` : '~';
}

/** Shorten paths embedded in a title without interpreting shell escapes in the command or output. */
export function cleanToolPaths(title: string, cwd: string): string {
  return title.replace(/"((?:[a-z]:[\\/]|\/)[^"\n]+)"|(?<!\S)((?:[a-z]:[\\/]|\/)[^\s"']+)/gi,
    (_, quoted: string | undefined, bare: string) => quoted ? `"${cleanCliPath(quoted, cwd)}"` : cleanCliPath(bare, cwd));
}
