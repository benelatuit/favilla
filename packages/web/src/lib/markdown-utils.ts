import { escapeHtml } from './html';

export const LONG_CODE_MIN = 12;
const UNBREAKABLE_SPAN_MIN = 16;
const MIN_BREAK_CHUNK = 4;

/**
 * Where the page loads a picture an answer names: one on the web or in the blob store as it is; one on this
 * computer (a path, a file URL, a pic: name) through the server, in the project of `session`.
 */
export function pictureSrc(src: string, session?: string, stamp?: string): string {
  if (!src || /^(?:https?:|data:|blob:)/i.test(src) || src.startsWith('/api/')) return src;
  let p = src;
  try {
    p = decodeURI(src);
  } catch {
    /* keep it as written */
  }
  const of = stamp && !/^pic:/i.test(p) ? `&of=${encodeURIComponent(stamp)}` : '';
  return `/api/image?path=${encodeURIComponent(p)}${session ? `&session=${encodeURIComponent(session)}` : ''}${of}`;
}

/**
 * Inserts invisible `<wbr>` break opportunities inside long unbroken runs (`>= 16` chars) at structural
 * boundaries (`/`, `\`, `://`, `:`, `-`, `_`, `?`, `&`, `=`, non-numeric `.`, and camelCase transitions)
 * so paths, URLs, and long identifiers wrap cleanly across lines without leaving large right-edge gaps or
 * adding any copyable characters. Short tokens and spaces in ordinary commands stay untouched.
 */
export function formatBreakableCode(text: string): { html: string; unbreakable: boolean } {
  if (text.length < LONG_CODE_MIN) return { html: escapeHtml(text), unbreakable: false };
  let unbreakable = false;
  const html = text.replace(/\S+/g, (run) => {
    if (run.length < LONG_CODE_MIN) return escapeHtml(run);
    const cuts: number[] = [];
    let lastCut = 0;
    for (let i = 0; i < run.length; ) {
      const rest = run.length - i;
      if (rest < MIN_BREAK_CHUNK) break;
      if (run.startsWith('://', i)) {
        const next = i + 3;
        if (next - lastCut >= MIN_BREAK_CHUNK && run.length - next >= MIN_BREAK_CHUNK) {
          cuts.push(next);
          lastCut = next;
        }
        i = next;
        continue;
      }
      const ch = run[i];
      const next = i + 1;
      const prev = i > 0 ? run[i - 1] : '';
      const after = next < run.length ? run[next] : '';
      const isSep =
        ch === '/' || ch === '\\' || ch === '-' || ch === '_' || ch === '?' || ch === '&' || ch === '=' ||
        (ch === ':' && after !== '/' && after !== '\\') ||
        (ch === '.' && !(/\d/.test(prev) && /\d/.test(after)));
      if (isSep) {
        if (next - lastCut >= MIN_BREAK_CHUNK && run.length - next >= MIN_BREAK_CHUNK) {
          cuts.push(next);
          lastCut = next;
        }
        i = next;
        continue;
      }
      if (i > 0 && /[a-z0-9]/.test(prev) && /[A-Z]/.test(ch)) {
        if (i - lastCut >= MIN_BREAK_CHUNK && run.length - i >= MIN_BREAK_CHUNK) {
          cuts.push(i);
          lastCut = i;
        }
      }
      i = next;
    }
    let maxSpan = 0;
    let prevPos = 0;
    for (const c of cuts) {
      if (c - prevPos > maxSpan) maxSpan = c - prevPos;
      prevPos = c;
    }
    if (run.length - prevPos > maxSpan) maxSpan = run.length - prevPos;
    if (maxSpan >= UNBREAKABLE_SPAN_MIN) unbreakable = true;
    if (!cuts.length) return escapeHtml(run);
    let out = '';
    let from = 0;
    for (const c of cuts) {
      out += escapeHtml(run.slice(from, c)) + '<wbr>';
      from = c;
    }
    return out + escapeHtml(run.slice(from));
  });
  return { html, unbreakable };
}

export const editedMarkdown = new WeakSet<Element>();
export function markMarkdownEdited(node: Element): void {
  const el = node.closest('.md');
  if (el) editedMarkdown.add(el);
}
