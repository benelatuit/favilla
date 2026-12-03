import fs from 'node:fs';
import path from 'node:path';
import type { Runtime } from '../runtime';
import { assetsDir, isInside, normalizeForCompare } from '../util/paths';
import { decodeFile } from '../util/text';

let cachedPointJs: string | undefined;
function inlinePointScript(): string {
  cachedPointJs ??= fs.readFileSync(path.join(assetsDir(), 'preview', 'point.js'), 'utf8').replace(/<\/script/gi, '<\\/script');
  return cachedPointJs;
}

const INLINE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
};

const MAX_PREVIEW_ASSET_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_BUNDLE_BYTES = 8 * 1024 * 1024;

function isLocalRel(ref: string): boolean {
  const s = ref.trim();
  if (!s || s.startsWith('#') || s.startsWith('//') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s) || /^[\\/]{2}/.test(s)) return false;
  return true;
}

async function resolveSafeAsset(baseDir: string, rawRef: string, allowedRoots: string[]): Promise<string | null> {
  if (!isLocalRel(rawRef)) return null;
  let clean = rawRef.split(/[?#]/)[0].trim();
  try {
    clean = decodeURIComponent(clean);
  } catch {
    return null;
  }
  if (!clean) return null;
  const candidate = path.resolve(baseDir, clean);
  const real = await fs.promises.realpath(candidate).catch(() => null);
  if (!real || !allowedRoots.some((root) => isInside(root, real))) return null;
  const st = await fs.promises.stat(real).catch(() => null);
  if (!st?.isFile() || st.size > MAX_PREVIEW_ASSET_BYTES) return null;
  return real;
}

async function inlineCssUrls(cssText: string, cssDir: string, allowedRoots: string[], budget: { used: number }): Promise<string> {
  const matches = [...cssText.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi)];
  if (!matches.length) return cssText;
  let out = '';
  let last = 0;
  for (const m of matches) {
    const idx = m.index ?? 0;
    out += cssText.slice(last, idx);
    last = idx + m[0].length;
    const real = await resolveSafeAsset(cssDir, m[2], allowedRoots);
    const mime = real ? INLINE_MIME[path.extname(real).toLowerCase()] : undefined;
    if (!real || !mime) {
      out += m[0];
      continue;
    }
    const buf = await fs.promises.readFile(real).catch(() => null);
    if (!buf || budget.used + buf.length > MAX_TOTAL_BUNDLE_BYTES) {
      out += m[0];
      continue;
    }
    budget.used += buf.length;
    out += `url("data:${mime};base64,${buf.toString('base64')}")`;
  }
  out += cssText.slice(last);
  return out;
}

/**
 * Bundles local relative CSS, JS, and image references inside allowed workspace/scratch roots into a self-contained
 * HTML string so `<iframe sandbox="allow-scripts" srcDoc={...}>` renders faithfully with an opaque null origin.
 */
export async function bundleStandaloneHtml(htmlFile: string, htmlText: string, allowedRoots: string[]): Promise<string> {
  const htmlDir = path.dirname(htmlFile);
  const roots = (await Promise.all(allowedRoots.map((r) => fs.promises.realpath(r).catch(() => path.resolve(r))))).filter(Boolean);
  const budget = { used: Buffer.byteLength(htmlText, 'utf8') };
  let out = htmlText;

  // 1. Inline relative <link rel="stylesheet" href="...">
  const linkMatches = [...out.matchAll(/<link\b[^>]*\brel\s*=\s*(['"])stylesheet\1[^>]*>/gi)];
  for (const m of linkMatches.reverse()) {
    const hrefMatch = /\bhref\s*=\s*(['"])([^'"]+)\1/i.exec(m[0]);
    if (!hrefMatch) continue;
    const real = await resolveSafeAsset(htmlDir, hrefMatch[2], roots);
    if (!real) continue;
    const buf = await fs.promises.readFile(real).catch(() => null);
    if (!buf || budget.used + buf.length > MAX_TOTAL_BUNDLE_BYTES) continue;
    budget.used += buf.length;
    const cssInlined = await inlineCssUrls(decodeFile(buf).text, path.dirname(real), roots, budget);
    const safeCss = cssInlined.replace(/<\/style/gi, '<\\/style');
    const idx = m.index ?? 0;
    out = `${out.slice(0, idx)}<style>${safeCss}</style>${out.slice(idx + m[0].length)}`;
  }

  // 2. Inline relative url(...) inside existing <style>...</style> blocks
  const styleMatches = [...out.matchAll(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi)];
  for (const m of styleMatches.reverse()) {
    const inlined = await inlineCssUrls(m[2], htmlDir, roots, budget);
    if (inlined === m[2]) continue;
    const idx = m.index ?? 0;
    out = `${out.slice(0, idx)}${m[1]}${inlined}${m[3]}${out.slice(idx + m[0].length)}`;
  }

  // 3. Inline relative <img ... src="...">
  const imgMatches = [...out.matchAll(/<img\b[^>]*\bsrc\s*=\s*(['"])([^'"]+)\1[^>]*>/gi)];
  for (const m of imgMatches.reverse()) {
    const real = await resolveSafeAsset(htmlDir, m[2], roots);
    const mime = real ? INLINE_MIME[path.extname(real).toLowerCase()] : undefined;
    if (!real || !mime) continue;
    const buf = await fs.promises.readFile(real).catch(() => null);
    if (!buf || budget.used + buf.length > MAX_TOTAL_BUNDLE_BYTES) continue;
    budget.used += buf.length;
    const replacedTag = m[0].replace(/\bsrc\s*=\s*(['"])([^'"]+)\1/i, `src="data:${mime};base64,${buf.toString('base64')}"`);
    const idx = m.index ?? 0;
    out = `${out.slice(0, idx)}${replacedTag}${out.slice(idx + m[0].length)}`;
  }

  // 4. Inline relative <script ... src="..."></script>
  const scriptMatches = [...out.matchAll(/<script\b([^>]*)\bsrc\s*=\s*(['"])([^'"]+)\2([^>]*)>\s*<\/script>/gi)];
  for (const m of scriptMatches.reverse()) {
    const real = await resolveSafeAsset(htmlDir, m[3], roots);
    if (!real) continue;
    const buf = await fs.promises.readFile(real).catch(() => null);
    if (!buf || budget.used + buf.length > MAX_TOTAL_BUNDLE_BYTES) continue;
    budget.used += buf.length;
    const attrs = `${m[1]} ${m[4]}`.replace(/\bdefer\b|\basync\b/gi, '').trim();
    const safeJs = decodeFile(buf).text.replace(/<\/script/gi, '<\\/script');
    const idx = m.index ?? 0;
    out = `${out.slice(0, idx)}<script${attrs ? ` ${attrs}` : ''}>${safeJs}</script>${out.slice(idx + m[0].length)}`;
  }

  // 5. Inject passive Favilla point-to-edit script so sandboxed previews support element picking via postMessage
  const pointTag = `<script>${inlinePointScript()}</script>`;
  const closeBody = /<\/body\s*>/i.exec(out);
  out = closeBody ? `${out.slice(0, closeBody.index)}${pointTag}${out.slice(closeBody.index)}` : `${out}${pointTag}`;

  return out;
}

/** Most recent non-empty pre-edit snapshot of `absFile` in the session's checkpoints that differs from current disk bytes. */
export async function earliestBeforeBuffer(rt: Runtime, sessionId: string, absFile: string, _cwd: string, currentBytes?: Buffer): Promise<Buffer | null> {
  if (!sessionId || !/^[a-zA-Z0-9_-]+$/.test(sessionId)) return null;
  const s = await rt.get(sessionId).catch(() => null);
  if (!s) return null;
  const real = await fs.promises.realpath(absFile).catch(() => absFile);
  const disk = currentBytes ?? (await fs.promises.readFile(real).catch(() => null));
  if (!disk) return null;
  return s.checkpoints.priorBufferAsync(real, disk);
}

export function decodeSnapshotText(buf: Buffer): string {
  return decodeFile(buf).text;
}
