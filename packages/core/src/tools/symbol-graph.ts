import { stat } from 'node:fs/promises';
import path from 'node:path';
import { normalizeForCompare, toForward } from '../util/paths';
import { peekWarmImporters } from './codeindex';
import { runRipgrep } from './ripgrep';

const cache = new Map<string, { at: number; text: string }>();
const testFile = /(?:^|\/)(?:test|tests|__tests__)\/|(?:[._-](?:test|spec)|_test)\.[^.]+$|(?:^|\/)test_[^/]*\.py$/i;

async function pairedTests(cwd: string, file: string): Promise<string[]> {
  const { dir, name, ext } = path.parse(file);
  const candidates = [path.join(dir, `${name}.test${ext}`), path.join(dir, `${name}.spec${ext}`), path.join(dir, '__tests__', `${name}.test${ext}`),
    path.join('test', `${name}.test${ext}`), path.join('tests', `${name}.test${ext}`)];
  if (ext === '.py') candidates.push(path.join('tests', `test_${name}.py`));
  if (ext === '.go') candidates.push(path.join(dir, `${name}_test.go`));
  const found = await Promise.all(candidates.map(async f => (await stat(path.join(cwd, f)).catch(() => null))?.isFile() ? toForward(f) : ''));
  return [...new Set(found.filter(Boolean))];
}

export async function lookupSymbolGraph(cwd: string, absFile: string, symbol: string): Promise<string> {
  if (!symbol || symbol.length < 3 || !/^[A-Za-z_$][\w$]*$/.test(symbol)) return '';
  const relSelf = toForward(path.relative(cwd, absFile));
  if (relSelf.startsWith('../') || path.isAbsolute(relSelf)) return '';
  const key = `${cwd}|${absFile}|${symbol}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 30_000) return hit.text;
  const result = await runRipgrep(['-n', '--no-heading', '--color', 'never', '-F', ...(symbol.includes('$') ? [] : ['-w']), '--max-columns=240', '--max-filesize=512K', '-g', '!.git', '-g', '!node_modules', '-g', '!dist', '-g', '!build', '-e', symbol, '.'], cwd, AbortSignal.timeout(150));
  const warm = new Set(peekWarmImporters(cwd, relSelf, [symbol]));
  const self = normalizeForCompare(absFile);
  const callers: string[] = [], tests: string[] = [], importers: string[] = [];
  for (const row of result.stdout.split(/\r?\n/)) {
    const m = /^(.+?):(\d+):(.*)$/.exec(row);
    if (!m || /^\s*(?:\/\/|#|\*|\/\*)/.test(m[3]) || !m[3].includes(symbol)) continue;
    const file = toForward(path.normalize(m[1]));
    if (normalizeForCompare(path.resolve(cwd, file)) === self) continue;
    (testFile.test(file) ? tests : warm.has(file) ? importers : callers).push(`${file}:${m[2]}`);
  }
  const section = (label: string, rows: string[], limit: number) => rows.length ? `${label}: ${rows.slice(0, limit).join(', ')}${rows.length > limit ? ` (+${rows.length - limit} more)` : ''}` : '';
  const parts = [section('callers', [...importers.sort(), ...callers.sort()], 4), section('tests', tests.length ? tests.sort() : await pairedTests(cwd, relSelf), 3)].filter(Boolean);
  const text = parts.length ? `\n\n[Symbol graph for \`${symbol}\` — ${parts.join(' | ')}]` : '';
  cache.delete(key);
  cache.set(key, { at: Date.now(), text });
  if (cache.size > 128) cache.delete(cache.keys().next().value!);
  return text;
}
