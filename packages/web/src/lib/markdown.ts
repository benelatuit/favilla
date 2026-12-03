import MarkdownIt from 'markdown-it';
import hljs from 'highlight.js/lib/common';
import { fileInCode, fileInLink, fileName, filesInText, localTarget, refKind, type FileRef, type RefKind } from './fileRefs';
import { editedMarkdown, formatBreakableCode, LONG_CODE_MIN, markMarkdownEdited, pictureSrc } from './markdown-utils';
import { glyphMarkup, type GlyphName } from '../components/glyphs';
import { escapeHtml } from './html';
import { mediaSrc } from './media';
import { remoteMode } from './remote';

export { formatBreakableCode, markMarkdownEdited, pictureSrc };

// The copy and check icons (components/glyphs.ts), written as markup because this HTML is built outside React; the
// check bold, as every other copy button's is.
const COPY_ICON = glyphMarkup('Copy', 14, 'i-copy') + glyphMarkup('Check', 14, 'i-check', 'bold');

/**
 * A file an answer names is marked with its kind: source and text, a picture, a video, a sound, a PDF, any other file.
 * The mark is the glyph used as a mask by the chip's own box (.file-ref::before, and a link's), so it adds no elements:
 * an answer can name a hundred files, and as markup of its own each mark was three more elements to parse and lay out.
 * The masks are the glyphs' own drawing, made once when the page starts.
 */
const KIND_GLYPH: Record<RefKind, GlyphName> = {
  text: 'FileCode',
  image: 'FileImage',
  video: 'FileVideo',
  audio: 'FileAudio',
  pdf: 'FileText',
  binary: 'FileBlank',
  other: 'FileBlank',
};

export function fileMarkRules(): string {
  return Object.entries(KIND_GLYPH)
    .map(([kind, glyph]) => {
      const svg = glyphMarkup(glyph, 16, 'mark').replace('<svg ', '<svg xmlns="http://www.w3.org/2000/svg" ');
      return `.file-ref[data-kind="${kind}"],a[data-local][data-kind="${kind}"]{--file-mark:url("data:image/svg+xml,${encodeURIComponent(svg)}")}`;
    })
    .join('\n');
}

if (typeof document !== 'undefined' && document.head) {
  const style = document.createElement('style');
  style.dataset.marks = 'files';
  style.textContent = fileMarkRules();
  document.head.append(style);
}

const md = new MarkdownIt({
  html: false,
  linkify: true,
  // A line break the model wrote is kept: answers that put each point on a line of its own, without a blank line
  // between, ran together into one block of text (2026-11-07).
  breaks: true,
  highlight(code: string, lang: string): string {
    try {
      const value = lang && hljs.getLanguage(lang) ? hljs.highlight(code, { language: lang, ignoreIllegals: true }).value : escapeHtml(code);
      return `<pre class="code"><div class="code-head"><span class="code-lang">${escapeHtml(lang || 'text')}</span><button type="button" class="code-copy" data-copy-code data-tip="Copy" aria-label="Copy">${COPY_ICON}</button></div><code class="hljs">${value}</code></pre>`;
    } catch {
      return '';
    }
  },
});

type Rule = (tokens: any[], idx: number, options: any, env: any, self: any) => string;

/** Han (with Extensions A and B–I and the compatibility ideographs), kana, bopomofo and Hangul: written without spaces. */
function isCjkChar(cp: number): boolean {
  return (
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0x20000 && cp <= 0x323af) ||
    (cp >= 0x3040 && cp <= 0x30ff) ||
    (cp >= 0x31f0 && cp <= 0x31ff) ||
    (cp >= 0x3100 && cp <= 0x312f) ||
    (cp >= 0x31a0 && cp <= 0x31bf) ||
    (cp >= 0x1100 && cp <= 0x11ff) ||
    (cp >= 0x3130 && cp <= 0x318f) ||
    (cp >= 0xac00 && cp <= 0xd7af)
  );
}

/**
 * The punctuation East Asian text sets in full width (、。「」（），：！ and the rest), which carries its own space. The
 * blocks also hold letters and numbers (々, 〇, full-width digits are outside them), so only their punctuation counts.
 */
function isCjkFullwidthPunct(cp: number): boolean {
  return (
    (cp >= 0x3001 && cp <= 0x303f) ||
    (cp >= 0xfe10 && cp <= 0xfe1f) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff01 && cp <= 0xff0f) ||
    (cp >= 0xff1a && cp <= 0xff20) ||
    (cp >= 0xff3b && cp <= 0xff40) ||
    (cp >= 0xff5b && cp <= 0xff65)
  ) && md.utils.isPunctChar(String.fromCodePoint(cp));
}

const isPunctOrSymbol = (ch: string, cp: number) => md.utils.isMdAsciiPunct(cp) || md.utils.isPunctChar(ch);

/** The code point that ends at `at` (exclusive), a surrogate pair read whole; a space at the start, U+FFFD for a lone half. */
function prevCodePoint(src: string, at: number): number {
  if (at <= 0) return 0x20;
  const low = src.charCodeAt(at - 1);
  if (low >= 0xdc00 && low <= 0xdfff) {
    const high = at >= 2 ? src.charCodeAt(at - 2) : 0;
    return high >= 0xd800 && high <= 0xdbff ? 0x10000 + ((high - 0xd800) << 10) + (low - 0xdc00) : 0xfffd;
  }
  return low >= 0xd800 && low <= 0xdbff ? 0xfffd : low;
}

/** The code point that starts at `at`, a surrogate pair read whole; a space past `max`, U+FFFD for a lone half. */
function nextCodePoint(src: string, at: number, max: number): number {
  if (at >= max) return 0x20;
  const high = src.charCodeAt(at);
  if (high >= 0xd800 && high <= 0xdbff) {
    const low = at + 1 < max ? src.charCodeAt(at + 1) : 0;
    return low >= 0xdc00 && low <= 0xdfff ? 0x10000 + ((high - 0xd800) << 10) + (low - 0xdc00) : 0xfffd;
  }
  return high >= 0xdc00 && high <= 0xdfff ? 0xfffd : high;
}

/**
 * Bold, italics and strikethrough in Chinese and Japanese. CommonMark's flanking rules expect a space beside a mark
 * that touches punctuation, and East Asian text has none: in `把**`config.json`**改掉` or `**（重点）**已经` the `**`
 * sits between punctuation and an ideograph, so it could neither open nor close and the asterisks showed as written
 * (2026-11-30). Such a run may open or close there too: between an ideograph and punctuation (inline code's backtick
 * and a link's bracket count), or next to full-width punctuation, which carries its own space. Only `*` and `~`: `_`
 * keeps CommonMark's rules inside words. A run with a space on that side is left as CommonMark has it.
 */
const BaseInlineState = md.inline.State;
class CjkInlineState extends BaseInlineState {
  override scanDelims(start: number, canSplitWord: boolean) {
    const res = super.scanDelims(start, canSplitWord);
    const marker = this.src.charCodeAt(start);
    if ((marker !== 0x2a && marker !== 0x7e) || (res.can_open && res.can_close)) return res;
    const lastCp = prevCodePoint(this.src, start);
    const nextCp = nextCodePoint(this.src, start + res.length, this.posMax);
    const lastCh = String.fromCodePoint(lastCp);
    const nextCh = String.fromCodePoint(nextCp);
    if (!res.can_open && !md.utils.isWhiteSpace(nextCp) && ((isCjkChar(lastCp) && isPunctOrSymbol(nextCh, nextCp)) || isCjkFullwidthPunct(nextCp))) {
      res.can_open = true;
    }
    if (!res.can_close && !md.utils.isWhiteSpace(lastCp) && ((isCjkChar(nextCp) && isPunctOrSymbol(lastCh, lastCp)) || isCjkFullwidthPunct(lastCp))) {
      res.can_close = true;
    }
    return res;
  }
}
md.inline.State = CjkInlineState;

// A mermaid fence becomes a diagram once the page draws it (lib/mermaid.ts); until then it shows its source.
const defaultFence = md.renderer.rules.fence as Rule;
md.renderer.rules.fence = ((tokens, idx, options, env, self) => {
  const t = tokens[idx];
  if (t.info.trim().split(/\s+/)[0] !== 'mermaid') return defaultFence(tokens, idx, options, env, self);
  return `<div class="mermaid-block" data-mermaid-src="${escapeHtml(t.content)}"><pre class="code"><code>${escapeHtml(t.content)}</code></pre></div>`;
}) as Rule;
const defaultLink: Rule = (md.renderer.rules.link_open as Rule | undefined) ?? ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
md.renderer.rules.link_open = ((tokens, idx, options, env, self) => {
  // A file on this computer is opened by the page (FileView's clicks), not by the browser: its address leads nowhere.
  if (tokens[idx].attrGet('data-local') !== null) tokens[idx].attrSet('href', '#');
  else {
    tokens[idx].attrSet('target', '_blank');
    tokens[idx].attrSet('rel', 'noopener noreferrer');
  }
  return defaultLink(tokens, idx, options, env, self);
}) as Rule;

// A picture shown by its path on this computer (![icon](design/icon.png), C:\…\shot.png, file:///…) is read
// through the server, which resolves a relative path in the session's project; the page itself cannot load it.
const defaultValidate = md.validateLink.bind(md);
md.validateLink = (url: string) => /^file:/i.test(url.trim()) || defaultValidate(url);
const defaultImage = md.renderer.rules.image as Rule;

/** The file on this computer an image's address names, or null for one on the web, in the blob store or a pic: name. */
function localOf(src: string): string | null {
  let p = src;
  try {
    p = decodeURI(src);
  } catch {
    /* keep it as written */
  }
  return localTarget(p);
}

/**
 * A video or a sound an answer shows with picture syntax (`![the intro](out/intro.mp4)`), standing alone as a figure.
 * On the computer it plays in place from the server, in the ranges the player asks for. A phone reaches the computer
 * only through its sealed channel, where no element can stream: there the figure is the file's name, and a tap opens
 * it in the media view, which plays it from there. It never goes to /api/image, which answers a video with 415.
 */
export function mediaFigure(local: string, kind: 'video' | 'audio', caption: string, session: string | undefined, phone = remoteMode): string {
  const data = `data-local="${escapeHtml(local)}"${session ? ` data-session="${escapeHtml(session)}"` : ''} data-kind="${kind}"`;
  const words = caption ? `<figcaption>${caption}</figcaption>` : '';
  if (phone) return `<figure class="md-figure is-media is-${kind}"><a href="#" class="md-media-open" ${data}>${escapeHtml(fileName(local))}</a>${words}</figure>`;
  const src = escapeHtml(mediaSrc(local, session));
  const player = kind === 'video' ? `<video controls playsinline preload="metadata" src="${src}" ${data}></video>` : `<audio controls preload="metadata" src="${src}" ${data}></audio>`;
  return `<figure class="md-figure is-media is-${kind}">${player}${words}</figure>`;
}

/** Words in a picture's alt or title that ask for its pixels to stay hard-edged when it is scaled. */
const PIXEL_WORDS = /\b(?:pixel[- ]?art|sprite ?sheets?|spritesheets?)\b/i;

md.renderer.rules.image = ((tokens, idx, options, env, self) => {
  const t = tokens[idx];
  const written = t.attrGet('src') ?? '';
  const figure = (t.meta as { figure?: string } | null)?.figure;
  // A picture inside a link is the link's, and stays as it was written.
  const local = figure ? localOf(written) : null;
  const kind = local ? refKind(local) : null;
  const caption = escapeHtml(self.renderInlineAsText(t.children ?? [], options, env));
  if (local && (kind === 'video' || kind === 'audio')) {
    if (figure === 'block') return mediaFigure(local, kind, caption, env?.session);
    // Within a line of text, or in a table, it is the file named, opening the media view as a link to it does.
    const data = `data-local="${escapeHtml(local)}"${env?.session ? ` data-session="${escapeHtml(env.session)}"` : ''} data-kind="${kind}"`;
    return `<a href="#" ${data}>${caption || escapeHtml(fileName(local))}</a>`;
  }
  t.attrSet('src', pictureSrc(written, env?.session, env?.stamp));
  t.attrSet('loading', 'lazy');
  // A picture on this computer opens in the media view (its size, its earlier version); any other in the viewer.
  if (local) {
    t.attrSet('data-local', local);
    if (env?.session) t.attrSet('data-session', String(env.session));
  }
  // Words in the title that size or place the picture are no tooltip.
  const words: string[] = String(t.attrGet('title') ?? '').split(/\s+/).filter(Boolean);
  const pixel = PIXEL_WORDS.test(`${caption} ${words.join(' ')}`) ? ' is-pixel' : '';
  const size = (words.includes('wide') ? ' is-wide' : words.includes('small') ? ' is-small' : '') + pixel;
  const rest = words.filter((w) => !LAYOUT_WORDS.has(w)).join(' ');
  if (rest) t.attrSet('title', rest);
  else t.attrs = ((t.attrs ?? []) as [string, string][]).filter(([k]) => k !== 'title');
  const img = defaultImage(tokens, idx, options, env, self);
  const side = figure === 'side' || (figure === 'block' && words.includes('side')) ? ' is-side' : '';
  if (figure === 'block' && !side) return `<figure class="md-figure${size}">${img}${caption ? `<figcaption>${caption}</figcaption>` : ''}</figure>`;
  if (side) return `<span class="md-figure${side}${size}">${img}${caption ? `<span class="md-caption">${caption}</span>` : ''}</span>`;
  if (figure === 'cell') return `<span class="md-figure is-cell">${img}</span>`;
  return img;
}) as Rule;

md.renderer.rules.code_inline = ((tokens, idx, options, _env, self) => {
  const token = tokens[idx];
  const { html, unbreakable } = formatBreakableCode(token.content);
  if (unbreakable) {
    const existing = token.attrGet('class');
    token.attrSet('class', existing ? `${existing} md-long-token` : 'md-long-token');
  }
  return `<code${self.renderAttrs(token)}>${html}</code>`;
}) as Rule;

const LAYOUT_WORDS = new Set(['wide', 'small', 'side']);

const CJK_START = /^[\s"“‘「『（(【《]*[\u3400-\u9fff\uf900-\ufaff]/;

/** Estimate visual width in Han-character units rather than raw string length. */
function visualUnits(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    n += s.charCodeAt(i) > 0x2e7f ? 1 : 0.55;
  }
  return n;
}

const ABBREV_TAIL = /(?:^|\s)(?:e\.g|i\.e|vs|etc|cf|al|Mr|Mrs|Ms|Dr|Prof|St|No|Fig|Vol|ch|sec|v\d+)$/i;
const OPEN_PAIRS: Record<string, string> = { '（': '）', '(': ')', '“': '”', '‘': '’', '「': '」', '『': '』', '【': '】', '《': '》' };
const CLOSE_SET = new Set(Object.values(OPEN_PAIRS));

/**
 * Breaks dense top-level prose at safe sentence boundaries, while keeping raw
 * message copy text, citations, code spans, lists, quotes, and character-by-character streaming invariants intact.
 */
md.core.ruler.push('prose_paragraphs', (state) => {
  const out: typeof state.tokens = [];
  const tokens = state.tokens;
  for (let i = 0; i < tokens.length; i++) {
    const open = tokens[i];
    const inline = tokens[i + 1];
    const close = tokens[i + 2];
    if (
      open?.type !== 'paragraph_open' ||
      open.level !== 0 ||
      open.attrGet('class') ||
      inline?.type !== 'inline' ||
      close?.type !== 'paragraph_close' ||
      !inline.children?.length
    ) {
      out.push(open);
      continue;
    }
    const kids = inline.children;
    const emitGroups = (groups: (typeof kids)[]) => {
      for (const g of groups) {
        out.push(
          Object.assign(new state.Token('paragraph_open', 'p', 1), { block: true }),
          Object.assign(new state.Token('inline', '', 0), { children: g, level: 1 }),
          Object.assign(new state.Token('paragraph_close', 'p', -1), { block: true }),
        );
      }
    };
    if (kids.some((c) => c.type === 'image' || c.type === 'softbreak' || c.type === 'hardbreak')) {
      // Only promote authored lines that are clearly separate prose sentences. Keep hard breaks, list-like
      // lines, and markup that might span a break exactly as the author wrote them.
      if (kids.length > 1 && kids.every((c, j) => j % 2 ? c.type === 'softbreak' :
        c.type === 'text' && CJK_START.test(c.content) && (j === kids.length - 1 || /[。！？][”’」』]?\s*$/.test(c.content)))) {
        emitGroups(kids.filter((_, j) => j % 2 === 0).map((c) => [c]));
        i += 2;
        continue;
      }
      out.push(open, inline, close);
      i += 2;
      continue;
    }
    const totalUnits = kids.reduce((sum, c) => sum + visualUnits(c.content || ''), 0);
    if (totalUnits < 145) {
      out.push(open, inline, close);
      i += 2;
      continue;
    }

    // Segment `kids` into top-level sentences (only splitting inside `text` tokens when inline nesting & brackets are 0).
    const sentences: { children: typeof kids; units: number }[] = [];
    let cur: typeof kids = [];
    let curUnits = 0;
    let inlineDepth = 0;
    const pairStack: string[] = [];

    const pushCurrent = () => {
      if (!cur.length) return;
      sentences.push({ children: cur, units: curUnits });
      cur = [];
      curUnits = 0;
    };

    for (const tok of kids) {
      if (tok.nesting === 1) {
        inlineDepth++;
        cur.push(tok);
        continue;
      }
      if (tok.nesting === -1) {
        inlineDepth = Math.max(0, inlineDepth - 1);
        cur.push(tok);
        continue;
      }
      if (tok.type !== 'text' || inlineDepth > 0 || !tok.content) {
        cur.push(tok);
        curUnits += visualUnits(tok.content || '');
        continue;
      }

      const text = tok.content;
      let segStart = 0;
      for (let pos = 0; pos < text.length; pos++) {
        const ch = text[pos];
        if (OPEN_PAIRS[ch]) {
          pairStack.push(OPEN_PAIRS[ch]);
          continue;
        }
        if (CLOSE_SET.has(ch)) {
          if (pairStack.length && pairStack[pairStack.length - 1] === ch) pairStack.pop();
          continue;
        }
        if (pairStack.length > 0) continue;

        const isCjkEnd = ch === '。' || ch === '！' || ch === '？';
        const isLatinEnd = ch === '.' || ch === '!' || ch === '?';
        if (!isCjkEnd && !isLatinEnd) continue;

        // Consume repeated terminal punctuation (e.g. "？！" or "...") and any immediate closing quote.
        let end = pos + 1;
        while (end < text.length && /[。！？.!?”’」』】》]/.test(text[end])) end++;

        if (isLatinEnd) {
          const before = text.slice(segStart, pos);
          // Require whitespace after Latin punctuation and an uppercase/CJK start (never split decimals like 1.67 or URLs).
          if (ABBREV_TAIL.test(before) || /\d$/.test(before)) continue;
          const after = text.slice(end);
          if (after.length > 0 && !/^\s+[A-Z\u4e00-\u9fff]/.test(after)) continue;
          if (after.length === 0) continue;
        } else {
          // If followed immediately inside the same text token by closing parens or citation space + "(", wait.
          const rest = text.slice(end);
          if (/^\s*[（(\[]/.test(rest)) continue;
        }

        const slice = text.slice(segStart, end);
        const trimmedStart = cur.length === 0 ? slice.replace(/^\s+/, '') : slice;
        if (trimmedStart) {
          cur.push(Object.assign(new state.Token('text', '', 0), { content: trimmedStart }));
          curUnits += visualUnits(trimmedStart);
        }
        pushCurrent();
        segStart = end;
        while (segStart < text.length && text[segStart] === ' ') segStart++;
        pos = segStart - 1;
      }

      if (segStart < text.length) {
        const tail = cur.length === 0 ? text.slice(segStart).replace(/^\s+/, '') : text.slice(segStart);
        if (tail) {
          cur.push(Object.assign(new state.Token('text', '', 0), { content: tail }));
          curUnits += visualUnits(tail);
        }
      }
    }
    pushCurrent();

    if (sentences.length < 2) {
      out.push(open, inline, close);
      i += 2;
      continue;
    }

    // Split only after a substantial chunk, never leaving a short final paragraph.
    const groups: (typeof kids)[] = [];
    let acc: typeof kids = [];
    let accUnits = 0;
    let remaining = sentences.reduce((s, x) => s + x.units, 0);

    for (let sIdx = 0; sIdx < sentences.length; sIdx++) {
      const sent = sentences[sIdx];
      const next = sentences[sIdx + 1];
      acc.push(...sent.children);
      accUnits += sent.units;
      remaining -= sent.units;

      if (accUnits >= 78 && remaining >= 44) {
        groups.push(acc);
        acc = [];
        accUnits = 0;
      } else if (next && acc.length) {
        const lastTok = acc[acc.length - 1];
        const firstNext = next.children[0];
        if (
          lastTok?.type === 'text' &&
          /[.!?]["'”’)]*$/.test(lastTok.content) &&
          firstNext &&
          (firstNext.type !== 'text' || /^[A-Za-z0-9]/.test(firstNext.content))
        ) {
          lastTok.content += ' ';
        }
      }
    }
    if (acc.length) groups.push(acc);

    if (groups.length <= 1) {
      out.push(open, inline, close);
      i += 2;
      continue;
    }

    emitGroups(groups);
    i += 2;
  }
  state.tokens = out;
});

/**
 * Pictures are laid out by where they stand, as a page sets its illustrations: alone in a paragraph, a figure with
 * its words under it (two or three in one paragraph side by side, for a before and an after); in a paragraph of text,
 * a small figure at its start beside the text, which wraps around it; in a table cell, a thumbnail. Each is shown at
 * its own size or less. A picture inside a link stays as it was written.
 */
md.core.ruler.push('figures', (state) => {
  const tokens = state.tokens;
  for (let i = 0; i < tokens.length; i++) {
    const kids = tokens[i].type === 'inline' ? tokens[i].children : null;
    if (!kids?.some((c) => c.type === 'image')) continue;
    let depth = 0;
    let linked = false;
    for (const c of kids) {
      if (c.type === 'link_open') depth++;
      else if (c.type === 'link_close') depth--;
      else if (c.type === 'image' && depth > 0) linked = true;
    }
    if (linked) continue;
    const open = tokens[i - 1];
    const close = tokens[i + 1];
    const images = kids.filter((c) => c.type === 'image');
    const mark = (figure: string) => images.forEach((c) => (c.meta = { ...(c.meta ?? {}), figure }));
    if (open?.type !== 'paragraph_open') {
      mark('cell');
      continue;
    }
    if (kids.every((c) => c.type === 'image' || c.type === 'softbreak' || (c.type === 'text' && !c.content.trim()))) {
      mark('block');
      tokens[i].children = images;
      if (!open.hidden) {
        open.tag = close.tag = 'div';
        open.attrSet('class', `md-figures${images.length > 1 ? ' is-row' : ''}`);
      }
      continue;
    }
    mark('side');
    const text = kids.filter((c) => c.type !== 'image');
    if (text[0]?.type === 'text') text[0].content = text[0].content.replace(/^\s+/, '');
    tokens[i].children = [...images, ...text];
  }
});

/**
 * A top-level paragraph that holds only a short bold phrase (**Changed**, **改了什么**) is a section label for what
 * follows, marked so the stylesheet can tie it to its block without touching bold sentences or inline emphasis.
 */
md.core.ruler.push('section_labels', (state) => {
  const tokens = state.tokens;
  for (let i = 1; i < tokens.length - 1; i++) {
    const open = tokens[i - 1];
    const rawKids = tokens[i].type === 'inline' ? tokens[i].children : null;
    if (!open || open.type !== 'paragraph_open' || open.level !== 0 || open.attrGet('class') || !rawKids) continue;
    // markdown-it's emphasis rule leaves empty text tokens where ** delimiters stood.
    const kids = rawKids.filter((c) => !(c.type === 'text' && !c.content));
    if (kids.length < 3 || kids[0].type !== 'strong_open' || kids[kids.length - 1].type !== 'strong_close') continue;
    let depth = 0;
    let broken = false;
    for (let j = 0; j < kids.length - 1; j++) {
      const k = kids[j].type;
      if (k === 'strong_open') depth++;
      else if (k === 'strong_close') depth--;
      if (depth < 1 || k === 'softbreak' || k === 'hardbreak' || k === 'image') {
        broken = true;
        break;
      }
    }
    if (broken) continue;
    const plain = kids.map((c) => c.content).join('').trim();
    if (plain.length >= 1 && plain.length <= 48 && !/[.!?。！？；;]/.test(plain)) {
      open.attrSet('class', 'md-label');
    }
  }
});

/**
 * A file the answer names becomes the file's name, which opens it (FileView), in place of a long path: written as
 * inline code (`src/store.ts:42`), as a path in the text (C:\app\src\store.ts:42), or as a link to a file here.
 */
md.core.ruler.push('file_refs', (state) => {
  const ref = (r: FileRef) => Object.assign(new state.Token('file_ref', '', 0), { meta: r });
  const text = (content: string) => Object.assign(new state.Token('text', '', 0), { content });
  for (const block of state.tokens) {
    if (block.type !== 'inline' || !block.children) continue;
    const kids = block.children;
    const out: typeof kids = [];
    let inLink = false;
    for (let i = 0; i < kids.length; i++) {
      const t = kids[i];
      if (t.type === 'link_open') {
        let close = i + 1;
        let label = '';
        for (; close < kids.length && kids[close].type !== 'link_close'; close++) label += kids[close].content;
        let href = String(t.attrGet('href') ?? '');
        try {
          href = decodeURI(href);
        } catch {
          /* keep it as written */
        }
        const r = close < kids.length ? fileInLink(href, label) : null;
        if (r) {
          out.push(ref(r));
          i = close;
          continue;
        }
        // Any other file here keeps its words and opens on a click.
        const local = localTarget(href);
        if (local) {
          const kind = refKind(local);
          t.attrSet('data-local', local);
          if (state.env?.session) t.attrSet('data-session', String(state.env.session));
          // Marked as the file it opens, before its words (fileMarkRules).
          t.attrSet('data-kind', kind);
        }
        inLink = true;
      } else if (t.type === 'link_close') inLink = false;
      else if (t.type === 'code_inline' && !inLink) {
        const r = fileInCode(t.content);
        if (r) {
          out.push(ref(r));
          continue;
        }
      } else if (t.type === 'text' && !inLink && /[\\/]/.test(t.content)) {
        const found = filesInText(t.content);
        if (found.length) {
          let at = 0;
          for (const f of found) {
            if (f.from > at) out.push(text(t.content.slice(at, f.from)));
            out.push(ref(f));
            at = f.to;
          }
          if (at < t.content.length) out.push(text(t.content.slice(at)));
          continue;
        }
      }
      out.push(t);
    }
    block.children = out;
  }
});
md.renderer.rules.file_ref = ((tokens, idx, _options, env) => {
  const { path, line, end } = tokens[idx].meta as FileRef;
  const lines = line ? `${line}${end ? `–${end}` : ''}` : '';
  // The chip shows the name only: the folder it is in comes on hover, cleaned for the open session (TooltipLayer), and
  // a name with no folder in front has nothing more to say.
  const tip = /[\\/]/.test(path) ? ` data-tip-path="${escapeHtml(path)}"` : '';
  const kind = refKind(path);
  const baseName = fileName(path);
  const { html: nameHtml, unbreakable } = formatBreakableCode(baseName);
  const atBreak = baseName.length >= LONG_CODE_MIN ? '<wbr>' : '';
  const data = `data-ctx="file" data-file="${escapeHtml(path)}"${line ? ` data-line="${line}"` : ''}${end ? ` data-end="${end}"` : ''}${env?.session ? ` data-session="${escapeHtml(env.session)}"` : ''} data-kind="${kind}"`;
  return `<span class="file-ref${unbreakable ? ' md-long-token' : ''}" role="button" tabindex="0" ${data}${tip}><span class="file-ref-name">${nameHtml}</span>${lines ? `<span class="file-ref-at">${atBreak}:${lines}</span>` : ''}</span>`;
}) as Rule;

const cache = new Map<string, string>();

/** `session`: whose project a relative picture path is in. `stamp`: the message the text is in, see pictureSrc. */
export function renderMarkdown(text: string, session?: string, stamp?: string): string {
  // A single short paragraph of words needs neither block parsing nor inline rules. Leave domains, paths,
  // long multi-sentence paragraphs, whitespace normalization and anything that could introduce markup to the renderer.
  if (text.length < 98 && /^\p{L}[\p{L}\p{M}\p{N} ,.!?，！？、]*$/u.test(text) && !text.endsWith(' ') && !/\.\S/u.test(text)) {
    return `<p>${escapeHtml(text)}</p>\n`;
  }
  // Only a text that shows a picture renders differently for another message.
  const of = `\n${stamp && text.includes('![') ? stamp : ''}\n${text}`;
  const key = `${session ?? ''}${of}`;
  // A text the session is never asked for while it renders (no file, link or picture of the project in it) renders the
  // same in every session: kept once for all of them, so a branch drawing its source's answers renders none again.
  const anyKey = `\u0000${of}`;
  const hit = cache.get(key) ?? cache.get(anyKey);
  if (hit !== undefined) return hit;
  let asked = false;
  const html = md.render(text, {
    stamp,
    get session() {
      asked = true;
      return session;
    },
  });
  if (cache.size > 400) cache.delete(cache.keys().next().value!);
  cache.set(asked ? key : anyKey, html);
  return html;
}

/**
 * The draft as it shows while it streams: an unfinished code fence closed, and the half-written marks on the last line
 * that would flash as stray text taken out or closed (a list item or heading with nothing in it yet, the backtick of
 * a code span still being written). Only the last line changes and it stays a line, so a settled prefix stays valid.
 */
function streamingSource(text: string, precedingFences = 0): string {
  const fences = precedingFences + (text.match(/^```/gm) ?? []).length;
  if (fences % 2) return `${text}\n\`\`\``;
  const start = text.lastIndexOf('\n') + 1;
  const last = text.slice(start);
  const shown = unfinishedLine(last);
  return shown === last ? text : text.slice(0, start) + shown;
}

function unfinishedLine(line: string): string {
  if (/^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]*$/.test(line) || /^ {0,3}#{1,6}[ \t]*$/.test(line)) return '';
  // Backticks in indented code are its text.
  if (!line.includes('`') || /^(?: {4}|\t)/.test(line)) return line;
  let open = '';
  let openAt = -1;
  for (const run of line.matchAll(/(?<!\\)`+/g)) {
    if (!open) {
      open = run[0];
      openAt = run.index;
    } else if (run[0].length === open.length) open = '';
  }
  if (!open) return line;
  if (!line.slice(openAt + open.length).trim()) return line.slice(0, openAt);
  const closing = /`*$/.exec(line)![0].length;
  return closing < open.length ? line + '`'.repeat(open.length - closing) : line;
}

/** Reference render of the whole streaming draft. */
export function renderFullStreaming(text: string, session?: string, stamp?: string): string {
  return md.render(streamingSource(text), { session, stamp });
}

let settled: { text: string; html: string; fences: number; session?: string; stamp?: string } | undefined;

function settledBoundary(tokens: ReturnType<typeof md.parse>, raw: string): { token: number; offset: number } | undefined {
  const lines = raw.split('\n');
  for (let i = tokens.length - 1; i >= 0; i--) {
    const t = tokens[i];
    if (t.level !== 0 || !t.map) continue;
    const [first, end] = t.map;
    let line: number;
    let token: number;
    if (t.type === 'fence' && end - first >= 2 && end < lines.length && lines[end - 1] === t.markup) {
      // The synthetic closing fence can move. Only an actual closing line with its newline settles it.
      line = end;
      token = i + 1;
    } else {
      const prev = tokens[i - 1];
      // A full line of the next top-level paragraph or heading, past a blank, cannot extend the previous one.
      if ((t.type !== 'paragraph_open' && t.type !== 'heading_open') || first >= lines.length - 1
          || first === 0 || /[^ \t]/.test(lines[first - 1]) || prev?.level !== 0
          || (prev.type !== 'paragraph_close' && prev.type !== 'heading_close')) continue;
      line = first;
      token = i;
    }
    let offset = 0;
    for (let n = 0; n < line; n++) offset += lines[n].length + 1;
    return { token, offset };
  }
}

export function renderStreamingParts(text: string, session?: string, stamp?: string): { prefix: string; tail: string } {
  // Reference definitions can change earlier inline tokens. CR normalization changes token line offsets.
  // Retain only one bounded prefix even when the stream goes away without a final answer.
  const prior = settled && settled.session === session && settled.stamp === stamp && text.startsWith(settled.text) ? settled : undefined;
  const offset = prior?.text.length ?? 0;
  const suffix = text.slice(offset);
  if (suffix.includes(']:') || suffix.includes('\r') || text.length > 128 * 1024) {
    settled = undefined;
    return { prefix: '', tail: renderFullStreaming(text, session, stamp) };
  }

  const env = { session, stamp };
  const tokens = md.parse(streamingSource(suffix, prior?.fences), env);
  const cut = settledBoundary(tokens, suffix);
  if (!cut) {
    settled = prior;
    return { prefix: prior?.html ?? '', tail: md.renderer.render(tokens, md.options, env) };
  }

  // At either boundary the last token in the prefix renders independently of the next token.
  const html = (prior?.html ?? '') + md.renderer.render(tokens.slice(0, cut.token), md.options, env);
  const fences = ((prior?.fences ?? 0) + (suffix.slice(0, cut.offset).match(/^```/gm) ?? []).length) % 2;
  settled = { text: text.slice(0, offset + cut.offset), html, fences, session, stamp };
  return { prefix: html, tail: md.renderer.render(tokens.slice(cut.token), md.options, env) };
}

type MountedPrefix = { html: string; end: ChildNode };

/** Keep the DOM of closed blocks. Only the still-changing suffix has to go through the HTML parser again. */
export function updateStreamingMarkdown(el: HTMLElement, parts: ReturnType<typeof renderStreamingParts>, prior?: MountedPrefix): MountedPrefix | undefined {
  const { prefix, tail } = parts;
  const edited = editedMarkdown.delete(el);
  if (!prefix) {
    el.innerHTML = tail;
    return;
  }
  // These two interactions change the markup themselves. Give them the same reset a full render would.
  if (prior && prior.end.parentNode === el && prefix.startsWith(prior.html) && !edited) {
    while (el.lastChild !== prior.end) el.lastChild!.remove();
    if (prefix.length > prior.html.length) el.insertAdjacentHTML('beforeend', prefix.slice(prior.html.length));
  } else {
    el.innerHTML = prefix;
  }
  const end = el.lastChild;
  if (tail) el.insertAdjacentHTML('beforeend', tail);
  return end ? { html: prefix, end } : undefined;
}

export { highlightCode } from './highlight';
