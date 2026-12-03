import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const normalized = (s: string) => s.trim().replace(/^"(.*)"$/, '$1').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
const globalBin = /(?:\\appdata\\roaming|^%appdata%)\\npm$|\\pnpm$|^%pnpm_home%$/;

/** Same ordering as the installer's registry edit. Compare normalized entries, retain their raw spelling. */
export function reconcileWindowsCliPath(rawUserPath: string, binDir: string): string | null {
  const entries = rawUserPath ? rawUserPath.split(';') : [];
  const want = normalized(binDir);
  const mine = entries.filter(e => normalized(e) === want);
  const first = entries.findIndex(e => normalized(e) === want || globalBin.test(normalized(e)));
  if (mine.length === 1 && normalized(entries[first]) === want) return null;
  const kept = entries.filter(e => normalized(e) !== want);
  const at = first >= 0 ? first : kept.length - Number(kept.at(-1) === '');
  kept.splice(at, 0, binDir);
  return kept.join(';');
}

/** Recognize only node wrappers invoking the CLI entry point of a source checkout, never arbitrary .cmd files. */
export function isStaleDevNpmShim(content: string): boolean {
  if (!/node(?:\.exe)?|%_prog%/i.test(content)) return false;
  const target = /"([^"\r\n]*[\\/]bin[\\/]favilla\.mjs)"/i.exec(content)?.[1];
  if (!target) return false;
  const legacy = /[\\/]packages[\\/]cli[\\/]bin[\\/]favilla\.mjs$/i;
  if (legacy.test(target)) return true;
  const npm = process.env.APPDATA && path.join(process.env.APPDATA, 'npm') + path.sep;
  const file = npm ? target.replace(/^%~?dp0%?[\\/]?/i, () => npm) : target;
  if (!path.isAbsolute(file)) return false;
  try { return legacy.test(fs.realpathSync(file)); }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT'; }
}

/** Installed copies carry the same raw-registry editor as NSIS. Portable copies must never register a temp path. */
export async function syncWindowsCliPath(resources: string, log: (text: string) => void): Promise<void> {
  const script = path.join(resources, 'favilla-user-path.ps1');
  const bin = path.join(resources, 'bin');
  if (!fs.existsSync(script) || !fs.existsSync(path.join(bin, 'favilla.cmd'))) return;
  const system32 = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
  const run = promisify(execFile);
  // reg query emits the stored (unexpanded) value. If Path is absent let the registry editor add it.
  const query = await run(path.join(system32, 'reg.exe'), ['query', 'HKCU\\Environment', '/v', 'Path'], { windowsHide: true })
    .catch(() => null);
  const raw = query?.stdout.match(/^\s*Path\s+REG_(?:EXPAND_)?SZ\s+([^\r\n]*)/im)?.[1];
  if (raw !== undefined && reconcileWindowsCliPath(raw, bin) === null) return;
  const npm = process.env.APPDATA && path.join(process.env.APPDATA, 'npm');
  if (npm) for (const name of ['fav', 'favilla']) {
    const file = path.join(npm, `${name}.cmd`);
    const text = await fs.promises.readFile(file, 'utf8').catch(() => '');
    if (isStaleDevNpmShim(text)) log(`Prioritizing the installed CLI over stale ${file}`);
  }
  const ps = path.join(system32, 'WindowsPowerShell/v1.0/powershell.exe');
  await run(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, 'add', bin, '-Notify'], { windowsHide: true, timeout: 15000 });
}
