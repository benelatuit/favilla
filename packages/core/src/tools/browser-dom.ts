export const KEYS: Record<string, { code: string; key: string; keyCode: number; text?: string }> = {
  enter: { code: 'Enter', key: 'Enter', keyCode: 13, text: '\r' },
  tab: { code: 'Tab', key: 'Tab', keyCode: 9 },
  escape: { code: 'Escape', key: 'Escape', keyCode: 27 },
  esc: { code: 'Escape', key: 'Escape', keyCode: 27 },
  backspace: { code: 'Backspace', key: 'Backspace', keyCode: 8 },
  delete: { code: 'Delete', key: 'Delete', keyCode: 46 },
  arrowdown: { code: 'ArrowDown', key: 'ArrowDown', keyCode: 40 },
  arrowup: { code: 'ArrowUp', key: 'ArrowUp', keyCode: 38 },
  arrowleft: { code: 'ArrowLeft', key: 'ArrowLeft', keyCode: 37 },
  arrowright: { code: 'ArrowRight', key: 'ArrowRight', keyCode: 39 },
  down: { code: 'ArrowDown', key: 'ArrowDown', keyCode: 40 },
  up: { code: 'ArrowUp', key: 'ArrowUp', keyCode: 38 },
  left: { code: 'ArrowLeft', key: 'ArrowLeft', keyCode: 37 },
  right: { code: 'ArrowRight', key: 'ArrowRight', keyCode: 39 },
  home: { code: 'Home', key: 'Home', keyCode: 36 },
  end: { code: 'End', key: 'End', keyCode: 35 },
  pageup: { code: 'PageUp', key: 'PageUp', keyCode: 33 },
  pagedown: { code: 'PageDown', key: 'PageDown', keyCode: 34 },
  space: { code: 'Space', key: ' ', keyCode: 32, text: ' ' },
};
export const MODIFIERS: Record<string, number> = { alt: 1, ctrl: 2, control: 2, meta: 4, cmd: 4, shift: 8 };

/**
 * Finds an element by a ref from the last element list, by CSS selector, or by its visible text with "text=…";
 * runs in the page. A ref whose element left the page finds nothing.
 */
export const FIND = `(q) => {
  if (/^e\\d+$/.test(q)) { const e = window.__favilla && window.__favilla.refs.get(q); return e && e.isConnected ? e : null; }
  if (q.startsWith('text=')) {
    const want = q.slice(5).trim().toLowerCase();
    const all = [...document.querySelectorAll('button, a, [role=button], [role=link], [role=tab], [role=menuitem], [role=option], input[type=submit], input[type=button], label, summary, option, li, [onclick], h1, h2, h3, span, div')];
    const visible = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    return all.find((e) => visible(e) && (e.innerText || e.value || '').trim().toLowerCase() === want)
      || all.find((e) => visible(e) && (e.innerText || e.value || '').trim().toLowerCase().includes(want)) || null;
  }
  return document.querySelector(q);
}`;

/**
 * The page's interactive elements (and the headings in view) as short lines with refs the model can act on:
 * '[e7] button "Save"', '[e8] textbox "Email" value="ada@x.io"'. Refs stay with their element for as long as
 * the page lives, so a ref from one call still works in the next; elements in view come first.
 */
export const SNAPSHOT = `(() => {
  const L = (window.__favilla ||= { refs: new Map(), ids: new WeakMap(), next: 0 });
  const MAX = 150, vw = innerWidth, vh = innerHeight;
  const clean = (s, n = 80) => { s = String(s || '').replace(/\\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
  const INPUT_ROLES = { checkbox: 'checkbox', radio: 'radio', button: 'button', submit: 'button', reset: 'button', image: 'button', range: 'slider', file: 'file', search: 'searchbox', number: 'spinbutton', color: 'colorpicker', hidden: null };
  const INTERACTIVE = 'a[href],button,input,select,textarea,summary,[role],[contenteditable=""],[contenteditable=true],[onclick],[tabindex]';
  const roleOf = (e) => {
    const r = e.getAttribute('role');
    if (r && !['presentation', 'none', 'generic', 'group', 'region', 'list', 'listitem', 'img', 'separator', 'status', 'alert', 'log', 'tooltip', 'navigation', 'main', 'banner', 'contentinfo', 'complementary', 'form', 'article', 'document', 'application', 'toolbar', 'tablist', 'menu', 'menubar', 'listbox', 'tree', 'grid', 'rowgroup', 'row', 'table', 'dialog', 'alertdialog', 'heading'].includes(r)) return r;
    const t = e.tagName;
    if (t === 'A') return e.hasAttribute('href') ? 'link' : null;
    if (t === 'BUTTON' || t === 'SUMMARY') return 'button';
    if (t === 'SELECT') return e.multiple ? 'listbox' : 'combobox';
    if (t === 'TEXTAREA') return 'textbox';
    if (t === 'INPUT') { const ty = (e.type || 'text').toLowerCase(); return ty in INPUT_ROLES ? INPUT_ROLES[ty] : 'textbox'; }
    if (t === 'IFRAME') return 'frame';
    if (e.isContentEditable && !(e.parentElement && e.parentElement.isContentEditable)) return 'textbox';
    if (/^H[1-6]$/.test(t)) return 'heading';
    if (e.hasAttribute('onclick') || (e.tabIndex >= 0 && e.hasAttribute('tabindex'))) return 'clickable';
    return null;
  };
  const nameOf = (e) => {
    const al = e.getAttribute('aria-label'); if (al) return al;
    const lb = e.getAttribute('aria-labelledby');
    if (lb) { const t = lb.split(/\\s+/).map((id) => (document.getElementById(id) || {}).innerText || '').join(' ').trim(); if (t) return t; }
    // A label's own words, without the text of the control it wraps (a select's options, say).
    const own = (l) => { const c = l.cloneNode(true); c.querySelectorAll('input,select,textarea,button').forEach((x) => x.remove()); return (c.textContent || '').trim(); };
    if (e.labels && e.labels.length) { const t = [...e.labels].map(own).join(' ').trim(); if (t) return t; }
    if (e.tagName === 'IFRAME') return e.title || e.name || e.src;
    if (e.tagName !== 'INPUT' && e.tagName !== 'TEXTAREA' && e.tagName !== 'SELECT') { const t = (e.innerText || '').trim(); if (t) return t; }
    const img = e.querySelector && e.querySelector('img[alt]');
    return e.getAttribute('placeholder') || e.getAttribute('title') || e.getAttribute('alt') || (img && img.alt) || e.getAttribute('name') || (e.type === 'submit' || e.type === 'button' ? e.value : '') || '';
  };
  const shown = (e, r) => {
    if (r.width < 1 || r.height < 1) return false;
    const s = getComputedStyle(e);
    return s.visibility !== 'hidden' && s.display !== 'none' && +s.opacity > 0.05;
  };
  const items = [];
  const seen = new Set();
  const walk = (root) => {
    for (const e of root.querySelectorAll('*')) {
      if (e.shadowRoot) walk(e.shadowRoot);
      let role = e.matches(INTERACTIVE) || /^H[1-6]$/.test(e.tagName) ? roleOf(e) : null;
      // A plain element styled as clickable that sits in nothing clickable: the buttons many apps draw with divs.
      if (!role && (e.tagName === 'DIV' || e.tagName === 'SPAN' || e.tagName === 'LI' || e.tagName === 'IMG' || e.tagName === 'svg') && !e.closest(INTERACTIVE)) {
        const s = getComputedStyle(e);
        if (s.cursor === 'pointer' && !(e.parentElement && getComputedStyle(e.parentElement).cursor === 'pointer')) role = 'clickable';
      }
      if (!role || seen.has(e)) continue;
      if (role === 'clickable' && e.parentElement && e.parentElement.closest('a[href],button,[role=button],[role=link],[role=tab],[role=menuitem],[role=option]')) continue;
      const r = e.getBoundingClientRect();
      if (!shown(e, r)) continue;
      seen.add(e);
      items.push({ e, role, inView: r.bottom > 0 && r.right > 0 && r.top < vh && r.left < vw });
    }
  };
  walk(document);
  items.sort((a, b) => (a.inView === b.inView ? 0 : a.inView ? -1 : 1));
  const lines = [];
  let more = 0;
  for (const it of items) {
    const e = it.e;
    if (it.role === 'heading') { if (it.inView && lines.length < MAX) lines.push('heading "' + clean(e.innerText, 100) + '"'); continue; }
    if (lines.length >= MAX) { more++; continue; }
    let id = L.ids.get(e);
    if (!id) { id = 'e' + (++L.next); L.ids.set(e, id); L.refs.set(id, e); }
    const st = [];
    const ty = (e.type || '').toLowerCase();
    if (e.disabled || e.getAttribute('aria-disabled') === 'true') st.push('disabled');
    if (e.tagName === 'INPUT' && (ty === 'checkbox' || ty === 'radio')) st.push(e.checked ? 'checked' : 'unchecked');
    else if (e.hasAttribute('aria-checked')) st.push(e.getAttribute('aria-checked') === 'true' ? 'checked' : 'unchecked');
    if (e.hasAttribute('aria-expanded')) st.push(e.getAttribute('aria-expanded') === 'true' ? 'expanded' : 'collapsed');
    if (e.getAttribute('aria-selected') === 'true' || (e.getAttribute('aria-current') && e.getAttribute('aria-current') !== 'false')) st.push('selected');
    if (e.tagName === 'SELECT') st.push('value="' + clean(e.selectedOptions[0] ? e.selectedOptions[0].text : '', 40) + '"');
    else if (e.tagName === 'TEXTAREA' || (e.tagName === 'INPUT' && it.role !== 'button' && it.role !== 'checkbox' && it.role !== 'radio' && it.role !== 'file')) st.push(ty === 'password' ? (e.value ? 'value=•••' : 'value=""') : 'value="' + clean(e.value, 40) + '"');
    if (e.tagName === 'A') st.push('→ ' + clean(e.getAttribute('href'), 60));
    if (!it.inView) st.push('(off screen)');
    lines.push('[' + id + '] ' + it.role + ' "' + clean(nameOf(e)) + '"' + (st.length ? ' ' + st.join(' ') : ''));
  }
  return { lines, more };
})()`;

/** The page's text for reading: headings, paragraphs, list items, table rows and links, in order. */
export const READ = `(() => {
  const root = document.querySelector('main, article, [role=main]') || document.body;
  if (!root) return '';
  const out = [];
  const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
  for (const e of root.querySelectorAll('h1,h2,h3,h4,h5,h6,p,li,pre,blockquote,tr,dt,dd,figcaption,label')) {
    if (e.closest('nav, footer, script, style, noscript')) continue;
    if (e.tagName !== 'TR' && e.parentElement && e.parentElement.closest('p,li,pre,blockquote,dt,dd')) continue;
    const r = e.getBoundingClientRect(); if (r.width < 1 && r.height < 1) continue;
    let t = e.tagName === 'TR' ? [...e.children].map((c) => clean(c.innerText)).join(' | ') : e.tagName === 'PRE' ? e.innerText : clean(e.innerText);
    if (!t) continue;
    if (/^H[1-6]$/.test(e.tagName)) t = '#'.repeat(+e.tagName[1]) + ' ' + t;
    else if (e.tagName === 'LI') t = '- ' + t;
    out.push(t);
  }
  const text = out.join('\\n');
  // Pages built from plain divs have little of the above: then all their text, as the browser lays it out.
  const all = (root.innerText || '').replace(/\\n{3,}/g, '\\n\\n');
  const letters = (s) => s.replace(/\\s+/g, '').length;
  return letters(text) * 2 >= letters(all) ? text : all;
})()`;

export const FILE_ORIGIN_ERROR = /from origin 'null'|CORS policy|ERR_FAILED.*\.(?:m?js|json)\b|tainted by cross-origin|SecurityError/i;
export function fileOriginNotes(url: string, log: string[]): string[] {
  return url.startsWith('file:') && log.some(line => FILE_ORIGIN_ERROR.test(line))
    ? ['Note: file:// pages block ES module imports, fetch(), and canvas pixel reads (origin "null"). Serve the folder over local HTTP on 127.0.0.1 to test modules and canvas cleanly.'] : [];
}

/** Strip TypeScript-only syntax (type assertions, non-null `!`, annotations) from a browser `js` snippet after a JS SyntaxError. */
export async function stripTsForEval(code: string): Promise<string | null> {
  try {
    const { transform } = await import('esbuild');
    const out = await transform(code, { loader: 'ts', target: 'esnext', format: 'esm', logLevel: 'silent' });
    const cleaned = out.code.trim().replace(/;\s*$/, '');
    if (!cleaned || cleaned === code.trim().replace(/;\s*$/, '')) return null;
    return cleaned;
  } catch {
    return null;
  }
}

export interface ElementSnapshotCache {
  refs: Map<string, string>;
  inView: Set<string>;
  headings: Set<string>;
  more: number;
}

/** Formats element refs and deduplicates unchanged lines against the previous same-URL snapshot. */
export function formatElementSnapshot(
  elements: { lines: string[]; more: number },
  prev: ElementSnapshotCache | undefined,
  saveNext: (next: ElementSnapshotCache) => void,
  dedupe: boolean,
): string {
  const full = () =>
    `Elements (act on them by ref, e.g. {"click": "e3"}):\n${elements.lines.join('\n')}${elements.more ? `\n… ${elements.more} more further down` : ''}`;
  if (!dedupe) return full();
  const curRefs = new Map<string, string>();
  const curInView = new Set<string>();
  const curHeadings = new Set<string>();
  for (const line of elements.lines) {
    const m = /^\[(e\d+)\]\s+(.*)$/.exec(line);
    if (m) {
      const offScreen = m[2].endsWith(' (off screen)');
      curRefs.set(m[1], offScreen ? m[2].slice(0, -' (off screen)'.length) : m[2]);
      if (!offScreen) curInView.add(m[1]);
    } else {
      curHeadings.add(line);
    }
  }
  saveNext({ refs: curRefs, inView: curInView, headings: curHeadings, more: elements.more });
  if (!prev) return full();
  const changedLines: string[] = [];
  let changedRefs = 0;
  for (const line of elements.lines) {
    const m = /^\[(e\d+)\]\s+(.*)$/.exec(line);
    if (m) {
      const core = m[2].endsWith(' (off screen)') ? m[2].slice(0, -' (off screen)'.length) : m[2];
      if (prev.refs.get(m[1]) !== core) {
        changedLines.push(line);
        changedRefs++;
      }
    } else if (!prev.headings.has(line)) {
      changedLines.push(line);
    }
  }
  let removedCount = 0;
  for (const id of prev.refs.keys()) if (!curRefs.has(id)) removedCount++;
  if (changedLines.length === 0 && removedCount === 0 && elements.more === prev.more) {
    const viewChanged = curInView.size !== prev.inView.size || [...curInView].some((id) => !prev.inView.has(id));
    const viewNote = viewChanged && curInView.size ? `; in view now: ${[...curInView].slice(0, 20).join(', ')}` : '';
    return `Elements: unchanged (${curRefs.size} active ref${curRefs.size === 1 ? '' : 's'}${viewNote}).`;
  }
  const unchangedCount = curRefs.size - changedRefs;
  if (unchangedCount > 8) {
    return (
      `Elements (${changedLines.length} updated/new; ${unchangedCount} unchanged refs still active${removedCount ? `, ${removedCount} removed` : ''}):` +
      (changedLines.length ? `\n${changedLines.join('\n')}` : '') +
      (elements.more ? `\n… ${elements.more} more further down` : '')
    );
  }
  return full();
}
