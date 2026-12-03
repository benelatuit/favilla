import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createServer, type ViteDevServer } from 'vite';
import { BrowserSession, findBrowser } from '../../core/src/tools/browser';
import { translate } from '../src/lib/i18n';
import { withAttached } from '../src/lib/paste';
import { asSent, resendable, resendBody } from '../src/lib/resend';
import type { Message } from '../src/lib/types';
import { readStyles } from './styles';

// The editor of a sent message looked like nothing else in the window: a speech bubble with no edge in some themes, a
// browser resize grip, three raised buttons that broke into rows on a phone and a note dangling under it. It is the
// composer's plate now, with the composer's bar; and a sent message goes again in one click under its card.

const state = vi.hoisted(() => ({ value: { activeId: 's1', ui: {} as Record<string, unknown>, session: null as unknown } }));
vi.mock('../src/lib/i18n', async (original) => {
  const i18n = await original<typeof import('../src/lib/i18n')>();
  return { ...i18n, useT: () => (key: string) => i18n.translate('zh-CN', key) };
});
vi.mock('../src/lib/store', async (original) => ({ ...(await original<typeof import('../src/lib/store')>()), useStore: (select: (s: unknown) => unknown) => select(state.value) }));
vi.mock('../src/lib/find', async (original) => ({ ...(await original<typeof import('../src/lib/find')>()), useFind: (select: (f: unknown, r: null) => unknown) => select({}, null) }));

const { UserCard, UserEdit } = await import('../src/components/timeline/UserCard');

const zh = (key: string) => translate('zh-CN', key);
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const WORDS = 'Then fix monthKey and run the chart tests.';
const LOG = Array.from({ length: 20 }, (_, i) => `row ${i + 1}`).join('\n');
const message = (text: string, pictures = 0): Message =>
  ({ id: 'u1', role: 'user', origin: 'user', turn: 't1', time: 1, parts: [{ type: 'text', text }, ...Array.from({ length: pictures }, () => ({ type: 'image', mediaType: 'image/png', data: PNG, name: 'chart.png' }))] }) as never;
const NOTE = 'Send again drops the conversation after this message; a new branch keeps it as it is.';

describe('the editor of a sent message, drawn', () => {
  const html = renderToStaticMarkup(createElement(UserEdit, { m: message(WORDS), text: WORDS }));
  const bar = html.split('<div class="user-edit-bar">')[1];

  it('is one plate holding its words and its bar, with no note under it', () => {
    expect(html).toMatch(/^<div class="turn-user is-editing"><div class="user-card user-edit">/);
    expect(html).not.toContain('user-edit-note');
    expect(html).not.toContain(`>${zh(NOTE)}<`);
    // The bar is the plate's last child.
    expect(html.endsWith('</div></div></div>')).toBe(true);
  });

  it('keeps the composer’s attach button first, then Cancel, the branch and Send again, flat', () => {
    expect(bar.startsWith(`<label class="icon-btn" data-tip="${zh('Attach images or files')}" aria-label="${zh('Attach images or files')}"><svg`)).toBe(true);
    const order = ['user-edit-gap', 'user-edit-cancel', 'user-edit-branch', 'user-edit-send'].map((c) => bar.indexOf(c));
    expect(order.every((at, i) => at > 0 && (i === 0 || at > order[i - 1]))).toBe(true);
    expect(bar).toContain(`<button type="button" class="btn btn-quiet is-small user-edit-cancel" data-keys="Esc">${zh('Cancel')}</button>`);
    // No raised .btn and no primary .btn on the two ways it goes.
    expect(bar).not.toMatch(/class="btn is-small"|btn-primary/);
  });

  it('names both ways it goes and says on each what becomes of the conversation, in words every language has', () => {
    expect(bar).toMatch(new RegExp(`<button type="button" class="user-edit-branch" aria-label="${zh('Send in a new branch')}" data-tip="${zh(NOTE)}"><svg[^>]*>.*?</svg><span class="user-edit-label">${zh('Send in a new branch')}</span></button>`));
    expect(bar).toMatch(new RegExp(`<button type="button" class="user-edit-send" aria-label="${zh('Send again')}" data-tip="${zh(NOTE)}" data-keys="Ctrl\\+Enter"><svg[^>]*>.*?</svg><span class="user-edit-label">${zh('Send again')}</span></button>`));
    for (const key of ['Cancel', 'Send in a new branch', 'Send again', NOTE]) expect(zh(key), key).not.toBe(key);
  });

  it('grows its box with the words, two lines at least, as the composer’s does', () => {
    expect(html).toMatch(/<textarea[^>]*rows="2"[^>]*>Then fix monthKey/);
  });
});

describe('the styles of the editor', () => {
  const turns = readStyles({ comments: false })['timeline/turns.css'];
  /** The declarations of every rule whose selector list names `selector` exactly, joined. */
  const rule = (selector: string) =>
    [...turns.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((m) => m[1].split(',').some((s) => s.trim() === selector)).map((m) => m[2]).join('\n');

  it('draws the composer’s plate: its corner, edge, sheet, lift and focus, with an edge in every theme', () => {
    const plate = rule('.user-card.user-edit');
    expect(plate).toMatch(/border-radius:\s*var\(--r-lg\);/);
    expect(plate).toMatch(/border:\s*1px solid var\(--rule-strong\)/);
    expect(plate).toMatch(/background:\s*var\(--sheet\)/);
    expect(plate).toMatch(/box-shadow:\s*var\(--highlight\),\s*var\(--shadow-1\)/);
    expect(plate).toMatch(/padding:\s*0/);
    expect(plate).toMatch(/width:\s*min\(92%,\s*640px\)/);
    expect(rule('.user-card.user-edit:focus-within')).toMatch(/border-color:\s*var\(--ink-4\)/);
    expect(rule('.user-card.user-edit.is-drop')).toMatch(/border-style:\s*dashed[\s\S]*border-color:\s*var\(--accent\)[\s\S]*background:\s*var\(--accent-wash\)/);
  });

  it('grows the words’ box with no resize grip', () => {
    const box = rule('.user-edit textarea');
    expect(box).toMatch(/field-sizing:\s*content/);
    expect(box).toMatch(/resize:\s*none/);
    expect(box).toMatch(/max-height:\s*260px/);
    expect(box).toMatch(/overflow-y:\s*auto/);
    expect(turns).not.toMatch(/resize:\s*vertical/);
  });

  it('lays the bar out as the composer’s, one row, its two ways flat', () => {
    expect(rule('.user-edit-bar')).toMatch(/flex-wrap:\s*nowrap[\s\S]*padding:\s*4px 8px 8px 10px/);
    const branch = rule('.user-edit-branch');
    expect(branch).toMatch(/border:\s*1px solid var\(--rule-strong\)/);
    const send = rule('.user-edit-send');
    expect(send).toMatch(/background:\s*var\(--accent\)/);
    expect(send).toMatch(/color:\s*var\(--accent-ink\)/);
    expect(send).toMatch(/height:\s*30px/);
    for (const flat of [branch, send]) expect(flat).not.toMatch(/box-shadow|999px/);
    expect(rule('.user-edit-send:hover:not(:disabled)')).toMatch(/var\(--accent-hover\)/);
    expect(rule('.user-edit-send:active:not(:disabled)')).toMatch(/translateY\(1px\)/);
    expect(rule('.user-edit-send:disabled')).toMatch(/background:\s*var\(--sheet-3\)[\s\S]*color:\s*var\(--ink-4\)/);
  });
});

describe('the card of a sent message', () => {
  it('draws a card no heavier for Send again until it is pointed at or focused', () => {
    state.value = { activeId: 's1', ui: {}, session: null };
    const html = renderToStaticMarkup(createElement(UserCard, { m: message(WORDS) }));
    // Copy and edit as before, and nothing more on the card as it is first drawn.
    expect(html).toContain(`aria-label="${zh('Copy message')}"`);
    expect(html).toContain(`aria-label="${zh('Edit and send again')}"`);
    expect(html).not.toContain('user-resend');
    expect(html.split('<svg').length - 1).toBe(2);
  });

  it('sends the message as it was: its words, the server attaching what it carried, or its pictures when it has no words', () => {
    const carried = message(withAttached(WORDS, [], [LOG]), 2);
    expect(resendBody(asSent(carried, WORDS))).toEqual({ text: WORDS });
    expect(resendBody(asSent(message('', 1), ''))).toEqual({ text: '', images: [{ keep: 0 }] });
    expect(resendable(asSent(message(''), ''))).toBe(false);
  });
});

// ── in the window ──────────────────────────────────────────────────────────

const executable = findBrowser();
const web = fileURLToPath(new URL('../', import.meta.url));

describe.runIf(!!executable)('the editor and Send again in the window', () => {
  let home: string;
  let vite: ViteDevServer;
  let browser: BrowserSession;
  let url: string;
  let n = 0;
  const js = <T,>(source: string) => browser.evaluate<T>(source);
  const send = (method: string, params: object = {}) => (browser as unknown as { send: (m: string, p: object) => Promise<unknown> }).send(method, params);
  const wait = (source: string, timeout = 6000) => vi.waitFor(async () => expect(await js(source), source).toBeTruthy(), { timeout, interval: 20 });
  const start = async (w: number, h: number, lang = 'en', theme = 'kiln') => {
    await browser.viewport(w, h, w > 600);
    await browser.open(`${url}?lang=${lang}&theme=${theme}&test=${++n}`);
    await wait('!!window.fixture && document.querySelectorAll(".user-card").length === 3', 15_000);
  };
  /** With VITEST_V60_SHOTS set to a folder, the states are saved there as pictures to look at. */
  const shots = process.env.VITEST_V60_SHOTS;
  const shoot = async (name: string, w: number, h: number) => {
    if (!shots) return;
    fs.mkdirSync(shots, { recursive: true });
    fs.writeFileSync(path.join(shots, `${name}.png`), await browser.exportPng(w, h));
  };
  /** A card pointed at, as the page hears a pointer come onto it. */
  const point = (id: string) => js(`document.querySelector('.turn-user[data-key="${id}"]').dispatchEvent(new PointerEvent('pointerover', { bubbles: true }))`);
  /** The editor of the first message, open with its undo line shown. */
  const edit = async () => {
    await js('fixture.setUi({ editing: "u1" })');
    await wait('!!document.querySelector(".user-edit-undo") && !!document.querySelector(".user-edit .thumb")');
  };
  /** How the editor sits in the window: overflow, its edges, and whether the bar is one row. */
  const measure = () =>
    js<{ page: number; inner: number; card: { left: number; right: number; width: number }; column: number; barRows: number; barCut: boolean; undoAbove: boolean; border: string; radius: string; resize: string }>(`(() => {
      const card = document.querySelector('.user-card.user-edit');
      const bar = card.querySelector('.user-edit-bar');
      const r = card.getBoundingClientRect();
      const tops = new Set([...bar.children].filter((c) => c.getBoundingClientRect().width > 0).map((c) => Math.round(c.getBoundingClientRect().top + c.getBoundingClientRect().height / 2)));
      const cs = getComputedStyle(card);
      return {
        page: document.documentElement.scrollWidth, inner: innerWidth,
        card: { left: r.left, right: r.right, width: r.width },
        column: document.querySelector('.timeline').clientWidth - parseFloat(getComputedStyle(document.querySelector('.timeline')).paddingLeft) - parseFloat(getComputedStyle(document.querySelector('.timeline')).paddingRight),
        barRows: tops.size, barCut: bar.scrollWidth > bar.clientWidth + 1,
        undoAbove: card.querySelector('.user-edit-undo').getBoundingClientRect().bottom <= bar.getBoundingClientRect().top + 1,
        border: cs.borderTopWidth + ' ' + cs.borderTopStyle, radius: cs.borderTopLeftRadius + ' ' + cs.borderBottomRightRadius,
        resize: getComputedStyle(card.querySelector('textarea')).resize,
      };
    })()`);

  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-v60-'));
    vite = await createServer({
      root: web,
      configFile: false,
      cacheDir: path.join(home, 'vite'),
      oxc: { jsx: { runtime: 'automatic' } },
      server: { host: '127.0.0.1', port: 0, hmr: false },
      plugins: [
        {
          name: 'test page',
          configureServer(server) {
            server.middlewares.use((req, res, next) => {
              if (!req.url?.startsWith('/fixture?')) return next();
              res.setHeader('Content-Type', 'text/html');
              res.end('<!doctype html><html lang="en"><meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div><script type="module" src="/test/v60-user-edit.fixture.ts"></script>');
            });
          },
        },
      ],
    });
    await vite.listen();
    url = `http://127.0.0.1:${(vite.httpServer!.address() as AddressInfo).port}/fixture`;
    browser = new BrowserSession(executable!, false, { visible: false, downloadDir: home });
    await browser.start();
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  }, 30_000);

  afterAll(async () => {
    const child = browser && (Reflect.get(browser, 'child') as ChildProcess | null);
    const closed = child && child.exitCode === null ? once(child as unknown as NodeJS.EventEmitter, 'close') : null;
    browser?.close();
    await closed;
    await vite?.close();
    if (home) fs.rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  });

  it('fits a 390 px phone in every language tried, its bar one row, the undo line over it, in a theme with no card edge', async () => {
    for (const [lang, theme] of [['en', 'kiln'], ['zh-CN', 'gesso'], ['de', 'kiln'], ['ru', 'sky']]) {
      await start(390, 844, lang, theme);
      await edit();
      await shoot(`phone-${lang}-${theme}`, 390, 844);
      const m = await measure();
      expect(m.page, lang).toBeLessThanOrEqual(m.inner);
      expect(m.card.left, lang).toBeGreaterThanOrEqual(0);
      expect(m.card.right, lang).toBeLessThanOrEqual(m.inner);
      expect(Math.abs(m.card.width - m.column), lang).toBeLessThan(1);
      expect(m.barRows, lang).toBe(1);
      expect(m.barCut, lang).toBe(false);
      expect(m.undoAbove, lang).toBe(true);
      expect(m.border, lang).toBe('1px solid');
      expect(m.radius, lang).toMatch(/^(\S+) \1$/);
      expect(m.resize, lang).toBe('none');
      // The branch is its mark alone on a phone, and still named.
      expect(await js('getComputedStyle(document.querySelector(".user-edit-branch .user-edit-label")).display')).toBe('none');
    }
  });

  it('sits as wide as the composer’s column at most on a desktop, its bar one row with every name written', async () => {
    await start(1280, 800);
    await edit();
    await shoot('desktop-en-kiln', 1280, 800);
    const m = await measure();
    expect(m.page).toBeLessThanOrEqual(m.inner);
    expect(m.card.width).toBeLessThanOrEqual(640);
    expect(m.barRows).toBe(1);
    expect(m.barCut).toBe(false);
    expect(await js('getComputedStyle(document.querySelector(".user-edit-branch .user-edit-label")).display')).not.toBe('none');
    expect(await js('getComputedStyle(document.querySelector(".user-edit-send")).boxShadow')).toBe('none');
  });

  it('shows Send again between copy and edit once a card is pointed at or focused, and not on a card no one reached', async () => {
    await start(1280, 800);
    expect(await js('document.querySelectorAll(".user-resend").length')).toBe(0);
    await point('u2');
    await wait(`!!document.querySelector('.turn-user[data-key="u2"] .user-resend')`);
    expect(await js(`[...document.querySelector('.turn-user[data-key="u2"] .user-actions').children].map((b) => b.className.includes('user-resend') ? 'resend' : b.getAttribute('aria-label')).join(' | ')`)).toBe('Copy message | resend | Edit and send again');
    expect(await js(`document.querySelector('.turn-user[data-key="u2"] .user-resend').dataset.tip`)).toBe(NOTE);
    expect(await js('document.querySelectorAll(".user-resend").length')).toBe(1);
    // By keys: focus reaching the card's copy button.
    await js(`document.querySelector('.turn-user[data-key="u1"] .user-actions .icon-btn').focus()`);
    await wait(`!!document.querySelector('.turn-user[data-key="u1"] .user-resend')`);
  });

  it('sends a message again in one click, cutting the conversation before the server answers', async () => {
    await start(390, 844);
    await point('u2');
    await wait(`!!document.querySelector('.turn-user[data-key="u2"] .user-resend')`);
    await js('document.querySelector(".turn-user[data-key=\\"u2\\"] .user-resend").click()');
    await wait('fixture.asked.some((a) => a.path === "/sessions/s1/fork")');
    const fork = await js<{ body: Record<string, unknown> }[]>('fixture.asked.filter((a) => a.path === "/sessions/s1/fork")');
    expect(fork).toHaveLength(1);
    expect(fork[0].body).toEqual({ message: 'u2', where: 'before', undo: false, text: 'Then fix monthKey and run the chart tests.', replace: true });
    // Drawn at once: the conversation up to the message, which shows as the one being got ready.
    expect(await js('fixture.getState().session.messages.map((m) => m.id).join(" ")')).toBe('u1 a1');
    expect(await js('fixture.getState().session.status')).toBe('running');
    expect(await js('fixture.getState().session.preparing.text')).toBe('Then fix monthKey and run the chart tests.');
  });

  it('opens the editor with what to do when the server no longer has the picture sent again', async () => {
    await start(390, 844);
    await point('u3');
    await wait(`!!document.querySelector('.turn-user[data-key="u3"] .user-resend')`);
    await js('document.querySelector(".turn-user[data-key=\\"u3\\"] .user-resend").click()');
    await wait('!!document.querySelector(".user-edit .user-edit-problem")');
    expect(await js('fixture.getState().ui.editing')).toBe('u3');
    expect(await js('document.querySelector(".user-edit-problem").textContent')).toContain('A picture of this message was not found');
    // The conversation is as it was.
    expect(await js('fixture.getState().session.messages.length')).toBe(5);
  });
});
