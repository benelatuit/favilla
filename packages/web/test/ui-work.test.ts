import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createServer, type ViteDevServer } from 'vite';
import { BrowserSession, findBrowser } from '../../core/src/tools/browser';
import { ATTACHED, pastedBlock } from '../../core/src/prompt/attached';

const executable = findBrowser();
const web = fileURLToPath(new URL('../', import.meta.url));

describe.runIf(!!executable)('work the open page uses', () => {
  let home: string;
  let vite: ViteDevServer;
  let browser: BrowserSession;
  let url: string;
  let n = 0;
  const js = <T,>(source: string) => browser.evaluate<T>(source);
  const wait = (source: string, timeout = 4000) => vi.waitFor(async () => expect(await js(source), source).toBeTruthy(), { timeout, interval: 30 });
  const frames = () => js('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');

  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-ui-work-'));
    process.env.FAVILLA_HOME = home;
    vite = await createServer({
      root: web, configFile: false, cacheDir: path.join(home, 'vite'),
      oxc: { jsx: { runtime: 'automatic' } },
      server: { host: '127.0.0.1', port: 0, hmr: false },
      plugins: [{
        name: 'test page',
        configureServer(server) {
          server.middlewares.use((req, res, next) => {
            if (req.url?.startsWith('/fixture?')) {
              res.setHeader('Content-Type', 'text/html');
              res.end('<!doctype html><html lang="en"><div id="root"></div><script type="module" src="/test/ui-work.fixture.ts"></script>');
            } else if (req.url?.startsWith('/fixture-page')) {
              res.setHeader('Content-Type', 'text/html');
              res.end('<!doctype html><p>Preview</p>');
            } else next();
          });
        },
      }],
    });
    await vite.listen();
    url = `http://127.0.0.1:${(vite.httpServer!.address() as AddressInfo).port}/fixture`;
    browser = new BrowserSession(executable!, false, { visible: false, downloadDir: home });
    await browser.start();
    await browser.viewport(1280, 800, true);
  }, 30_000);

  afterAll(async () => {
    const child = browser && (Reflect.get(browser, 'child') as ChildProcess | null);
    const closed = child && child.exitCode === null ? once(child, 'close') : null;
    browser?.close();
    await closed;
    await vite?.close();
    if (home) fs.rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  });

  beforeEach(async () => {
    if (n) await js('localStorage.clear()');
    await browser.open(`${url}?test=${++n}`);
    await wait('!!document.querySelector(".composer textarea")');
  }, 30_000);

  it.each([1280, 390])('selects and copies steers without activating adjacent controls at %i px', async (width) => {
    const [w, h] = await js<[number, number]>('[innerWidth, innerHeight]');
    await browser.viewport(width, width === 390 ? 844 : 800);
    onTestFinished(() => browser.viewport(w, h));
    // Load the selection and queue styles the application ships. Exercise the actual pointer path, not a scripted selection.
    await js(`Promise.all([import('/src/styles/base.css'), import('/src/styles/composer.css')]).then(() => true)`);
    const steer = 'Keep the original 原文';
    const queued = 'First line\nSecond line\nThird line\nLast line';
    await js(`fixture.seedToolchainBugs(); fixture.status('running', 800);
      fixture.emit({ type: 'message.added', sessionId: 'a', message: { id: 'selection-steer', role: 'user', origin: 'tool', time: 300, parts: [{ type: 'text', synthetic: true, text: 'internal', said: ${JSON.stringify(steer)} }] } });
      fixture.emit({ type: 'queue', sessionId: 'a', items: [{ id: 'waiting', text: ${JSON.stringify(queued)}, images: 0 }] })`);
    await wait('document.querySelector(".is-steer .user-text") && document.querySelector(".queued-text") && !!document.querySelector(".turn-toggle")');
    const folded = () => js('document.querySelector(".turn-toggle").ariaExpanded');
    const sendMouse = (type: string, x: number, y: number, buttons: number) => browser['send']('Input.dispatchMouseEvent', { type, x, y, buttons, button: 'left', clickCount: 1 });
    const select = async (selector: string, words: string) => {
      const sel = JSON.stringify(selector);
      await js(`document.querySelector(${sel}).scrollIntoView({ block: 'center' })`);
      await frames();
      // The first run of text, which a message's words keep in a span of their own.
      const point = (end: boolean) => js<[number, number]>(`(() => {
        const text = document.createTreeWalker(document.querySelector(${sel}), NodeFilter.SHOW_TEXT).nextNode();
        const r = document.createRange(); r.setStart(text, ${end ? 'text.length' : '0'}); r.collapse(true);
        const b = r.getBoundingClientRect();
        return [b.x, b.y + b.height / 2];
      })()`);
      const [x, y] = await point(false);
      await sendMouse('mousePressed', x + 0.5, y, 1);
      let release = [x, y];
      try {
        await sendMouse('mouseMoved', x + 8, y, 1);
        if (words.includes('\n')) {
          const bottom = await js<number>(`document.querySelector(${sel}).getBoundingClientRect().bottom`);
          await sendMouse('mouseMoved', x + 12, bottom + 6, 1);
          await wait(`(() => { const el = document.querySelector(${sel}); return el.scrollTop + el.clientHeight >= el.scrollHeight - 1 })()`);
        }
        const [ex, ey] = await point(true);
        await sendMouse('mouseMoved', ex - 0.5, ey, 1);
        release = [ex - 0.5, ey];
      } finally {
        await sendMouse('mouseReleased', release[0], release[1], 0);
      }
      expect(await js('getSelection().toString()')).toBe(words);
      // Observe the native copy event without replacing the machine's clipboard.
      await js(`document.addEventListener('copy', e => { window.copied = getSelection().toString(); e.preventDefault() }, { once: true }); window.copied = null`);
      await browser.act({ press: process.platform === 'darwin' ? 'meta+c' : 'ctrl+c' });
      expect(await js('window.copied')).toBe(words);
    };
    await select('.is-steer .user-text', steer);
    expect.soft(await js('getComputedStyle(document.querySelector(".is-steer .user-text"), "::selection").backgroundColor')).not.toBe(await js('getComputedStyle(document.querySelector(".is-steer .user-card")).backgroundColor'));
    await select('.queued-text', queued);
    expect(await js('document.querySelector(".queued-text").textContent')).toBe(queued);
    expect(await js('fixture.asks.some(a => a.endsWith("/unqueue"))')).toBe(false);
    await select('.answer .md p', 'Done alpha.');
    expect(await folded()).toBe('false');
    await browser.act({ click: '.turn-toggle' });
    expect(await folded()).toBe('true');
    // The fold opens over a fifth of a second (Reveal): its rows are where they will stay once it has.
    await wait('!document.querySelector(".reveal.is-open:not(.is-settled)")');
    await select('[data-find="settled-fail"] .step-error', 'Error: old_string not found in src/alpha.ts');
    expect(await folded()).toBe('true');
    await browser.act({ click: '.turn-toggle' });
    expect(await folded()).toBe('false');
  });

  it('restores all four composer fields after a refused send and keeps them in their own session', async () => {
    await js('fixture.compose("Keep my draft"); fixture.attachments()');
    await wait('!!document.querySelector(".thumb-remove") && !!document.querySelector(".pointed-remove")');
    await js('fixture.send(true)');
    await wait('document.querySelector("textarea").value === "Keep my draft"');
    expect(await js('document.querySelectorAll(".thumb-remove").length')).toBe(1);
    expect(await js('document.querySelectorAll(".pointed-chip:not(.is-paste)").length')).toBe(1);
    expect(await js('document.querySelectorAll(".is-paste").length')).toBe(1);

    await js('fixture.open("b")');
    await frames();
    expect(await js('document.querySelector("textarea").value')).toBe('');
    expect(await js('document.querySelectorAll(".thumb-remove,.pointed-remove").length')).toBe(0);
    await js('fixture.open("a")');
    await frames();
    expect(await js('document.querySelector("textarea").value')).toBe('Keep my draft');
    expect(await js('document.querySelectorAll(".thumb-remove,.pointed-remove").length')).toBe(3);
    await js('fixture.send(false)');
    await wait('fixture.sent.length === 2');
    const sent = await js<{ text: string; images: unknown[] }[]>('fixture.sent');
    expect(sent[1]).toEqual(sent[0]);
    expect(sent[1].text).toContain('<pasted');
    expect(sent[1].text).toContain('#the-button');
    expect(sent[1].images).toHaveLength(1);
  });

  it.each([1280, 390])('shows the pictures of a message sent while it works, waiting and once read, and sends them again whole after a stop at %i px', async (width) => {
    const [w, h] = await js<[number, number]>('[innerWidth, innerHeight]');
    await browser.viewport(width, width === 390 ? 844 : 800);
    onTestFinished(() => browser.viewport(w, h));
    await js(`Promise.all([import('/src/styles/base.css'), import('/src/styles/composer.css')]).then(() => true)`);
    const stored = (n: number, name: string) => ({ id: `img-0${n}`, mediaType: 'image/png', blob: `b-${n}`, name, width: 64, height: 48 });
    const part = (queueId: string, n: number, name: string) => ({ type: 'image', queueId, ...stored(n, name), data: '', url: `/api/blob/b-${n}` });
    const srcs = (selector: string) => js<string[]>(`[...document.querySelectorAll(${JSON.stringify(selector)})].map((img) => img.getAttribute('src'))`);
    const viewer = () => js<{ index: number; images: string[] } | null>('(v => v && { index: v.index, images: v.images.map((i) => i.src) })(fixture.getState().ui.viewer)');

    // Waiting: the row shows the pictures, and the viewer opens on them.
    await js(`fixture.status('running', 800); fixture.emit({ type: 'queue', sessionId: 'a', items: [
      { id: 'q-pics', text: 'Compare these', images: 2, at: 1, attachments: ${JSON.stringify([stored(1, 'before.png'), stored(2, 'after.png')])} },
      { id: 'q-many', text: 'And these', images: 5, at: 2, attachments: ${JSON.stringify([1, 2, 3, 4, 5].map((n) => stored(n, `shot-${n}.png`)))} },
      { id: 'q-old', text: 'From an older server', images: 1, at: 3 },
    ] })`);
    await wait('document.querySelectorAll(".queued-thumbs img").length === 5');
    expect(await srcs('.queued-item:nth-child(1) .queued-thumbs img')).toEqual(['/api/blob/b-1', '/api/blob/b-2']);
    expect(await js('document.querySelector(".queued-item:nth-child(2) .queued-more").textContent')).toBe('+2');
    expect(await js('!!document.querySelector(".queued-item:nth-child(3) .queued-images") && !document.querySelector(".queued-item:nth-child(3) .queued-thumbs")')).toBe(true);
    // The pictures keep the row one line high.
    expect(await js<number>('Math.max(...[...document.querySelectorAll(".queued-item")].map((li) => li.getBoundingClientRect().height))')).toBeLessThanOrEqual(34);
    await js('document.querySelectorAll(".queued-item:nth-child(1) .queued-thumbs button")[1].click()');
    expect(await viewer()).toEqual({ index: 1, images: ['/api/blob/b-1', '/api/blob/b-2'] });

    // Read at the next step: the note's words and the two pictures, without the line that names them for the model.
    await js(`fixture.emit({ type: 'queue', sessionId: 'a', items: [] });
      fixture.emit({ type: 'message.added', sessionId: 'a', message: { id: 'steer-pics', role: 'user', origin: 'tool', time: 950, parts: [
        { type: 'text', synthetic: true, text: 'User message sent mid-turn (answer quick questions and continue):\\nCompare these', said: 'Compare these', queueId: 'q-pics' },
        { type: 'text', synthetic: true, text: 'Attached session images (virtual paths): img-01 before.png; img-02 after.png', queueId: 'q-pics' },
        ${JSON.stringify(part('q-pics', 1, 'before.png'))}, ${JSON.stringify(part('q-pics', 2, 'after.png'))},
        { type: 'text', synthetic: true, text: 'User message sent mid-turn (answer quick questions and continue):\\nOnly words', said: 'Only words', queueId: 'q-words' },
      ] } })`);
    await wait('document.querySelectorAll(".is-steer .user-images img").length === 2');
    expect(await srcs('.is-steer .user-images img')).toEqual(['/api/blob/b-1', '/api/blob/b-2']);
    expect(await js('[...document.querySelectorAll(".is-steer .user-card")].map((c) => c.textContent)')).toEqual(['Compare these', 'Only words']);
    expect(await js('document.querySelectorAll(".is-steer .steer-label").length')).toBe(1);
    await js('document.querySelector(".is-steer .user-images button").click()');
    expect(await viewer()).toEqual({ index: 0, images: ['/api/blob/b-1', '/api/blob/b-2'] });

    // Stopped before it read the next one: back in the box by address, and sent again with the bytes.
    const before = await js<number>('fixture.sent.length');
    await js(`fixture.status('idle', 800); fixture.emit({ type: 'queue', sessionId: 'a', items: [], returned: [
      { id: 'q-back', text: 'One more look', images: ${JSON.stringify([part('q-back', 3, 'three.png'), part('q-back', 4, 'four.png')])} },
    ] })`);
    await wait('document.querySelectorAll(".composer .thumb img").length === 2 && document.querySelector("textarea").value === "One more look"');
    expect(await srcs('.composer .thumb img')).toEqual(['/api/blob/b-3', '/api/blob/b-4']);
    await js('fixture.send(false)');
    await wait(`fixture.sent.length === ${before + 1}`);
    expect((await js<{ text: string; images: unknown[] }[]>('fixture.sent')).at(-1)).toEqual({
      text: 'One more look',
      images: [
        { mediaType: 'image/png', name: 'three.png', data: btoa('picture b-3') },
        { mediaType: 'image/png', name: 'four.png', data: btoa('picture b-4') },
      ],
    });
    await wait('document.querySelectorAll(".composer .thumb img").length === 0');

    // A picture the server no longer has: nothing is sent, and the message stays in the box.
    await js(`fixture.emit({ type: 'queue', sessionId: 'a', items: [], returned: [
      { id: 'q-gone', text: 'Lost one', images: [${JSON.stringify({ ...part('q-gone', 5, 'gone.png'), blob: 'gone', url: '/api/blob/gone' })}] },
    ] })`);
    await wait('document.querySelectorAll(".composer .thumb img").length === 1');
    await js('fixture.send(false)');
    await wait('fixture.getState().toasts.some((t) => t.level === "error" && t.text.startsWith("Could not load an attached image"))');
    expect(await js('document.querySelector("textarea").value')).toBe('Lost one');
    expect(await srcs('.composer .thumb img')).toEqual(['/api/blob/gone']);
    expect(await js('fixture.sent.length')).toBe(before + 1);
  });

  it('shows a message sent while it worked, and one still being made ready, as a sent message shows, and says when the model cannot see the pictures', async () => {
    const chips = (scope: string) => js<string[]>(`[...document.querySelectorAll(${JSON.stringify(`${scope} .file-chip`)})].map((c) => c.textContent.trim())`);
    const raw = (scope: string) => js<boolean>(`/Attached by the user|<pasted|<file|<element/.test(document.querySelector(${JSON.stringify(scope)}).textContent)`);

    // Read at a step: the words, then a chip for the paste, the file and the element, as the TUI and the preview attach them.
    const said = `Check the log${ATTACHED}<element page="http://127.0.0.1/" selector="#save" label="Save button">\nmarkup: <button>Save</button>\n</element>\n\n${pastedBlock('line one\nline two', 1)}\n\n<file path="src/date.ts">\nexport const year = 2026;\n</file>`;
    await js(`fixture.emit({ type: 'message.added', sessionId: 'a', message: { id: 'steer-attached', role: 'user', origin: 'tool', time: 960, parts: [
      { type: 'text', synthetic: true, text: ${JSON.stringify(`User message sent mid-turn (answer quick questions and continue):\n${said}`)}, said: ${JSON.stringify(said)}, queueId: 'q-attached' },
    ] } })`);
    await wait('!!document.querySelector(".is-steer .user-files")');
    expect(await js('document.querySelector(".is-steer .user-text").textContent')).toBe('Check the log');
    expect(await chips('.is-steer')).toEqual(['Pasted text 1 2 lines', 'src/date.ts', 'Save button']);
    expect(await raw('.is-steer')).toBe(false);
    await js('document.querySelector(".is-steer .file-chip").click()');
    await wait('!!document.querySelector(".is-steer .user-pasted")');
    expect(await js('document.querySelector(".is-steer .user-pasted").textContent')).toBe('line one\nline two');

    // Made ready before it joins: its pictures load from the copies the server keeps, in the window that sent it, in
    // any other and in a page opened meanwhile alike.
    await js('fixture.compose("Make it ready"); fixture.attachments()');
    await wait('document.querySelectorAll(".thumb-remove").length === 1 && document.querySelectorAll(".pointed-remove").length === 2');
    await js('fixture.send(false)');
    await wait('fixture.sent.length === 1');
    const sent = (await js<{ text: string }[]>('fixture.sent'))[0];
    const ref = { id: 'img-1', mediaType: 'image/png', blob: 'b1', name: 'shot.png', width: 8, height: 8 };
    await js(`fixture.emit({ type: 'preparing', sessionId: 'a', text: ${JSON.stringify(sent.text)}, images: 1, attachments: [${JSON.stringify(ref)}] })`);
    await wait('document.querySelectorAll(".is-preparing .user-images img").length === 1');
    expect(await js('document.querySelector(".is-preparing .user-images img").getAttribute("src")')).toBe('/api/blob/b1');
    expect(await js('document.querySelector(".is-preparing .user-images img").getAttribute("alt")')).toBe('shot.png');
    expect(await js('document.querySelector(".is-preparing .user-text").textContent')).toBe('Make it ready');
    expect((await chips('.is-preparing')).length).toBe(2);
    expect(await raw('.is-preparing')).toBe(false);
    await js(`fixture.emit({ type: 'preparing', sessionId: 'a', text: null })`);
    await wait('!document.querySelector(".is-preparing")');
    const second = { ...ref, id: 'img-2', blob: 'b2', name: undefined };
    await js(`import('/src/lib/store.ts').then(({ getState, setState }) => { const s = getState(); setState({ session: { ...s.session, preparing: undefined, live: { ...s.session.live, preparing: { text: 'From the phone', images: 2, attachments: [${JSON.stringify(ref)}, ${JSON.stringify(second)}] } } } }); return true; })`);
    await wait('document.querySelectorAll(".is-preparing .user-images img").length === 2');
    expect(await js('[...document.querySelectorAll(".is-preparing .user-images img")].map((i) => i.getAttribute("src") + " " + i.getAttribute("alt")).join(", ")')).toBe('/api/blob/b1 shot.png, /api/blob/b2 Image 2');
    expect(await js('document.querySelectorAll(".is-preparing .file-chip").length')).toBe(0);
    await js(`fixture.emit({ type: 'preparing', sessionId: 'a', text: null })`);

    // Before sending: one line when the model the pictures go to cannot see them, none while that is not known.
    await js('fixture.attachments()');
    await wait('document.querySelectorAll(".thumb-remove").length === 1');
    expect(await js('!!document.querySelector(".thumbs-note")')).toBe(false);
    await js('fixture.vision(false)');
    await wait('!!document.querySelector(".thumbs-note")');
    expect(await js('document.querySelector(".thumbs-note").textContent')).toBe('This model cannot see images, so it gets only their names.');
    await js('fixture.vision(true)');
    await wait('!document.querySelector(".thumbs-note")');
  });

  it('says on its line that the user stopped a command, where its view marks the stop', async () => {
    await js('fixture.commands()');
    await wait('!!document.querySelector(".process-head")');
    await js('document.querySelector(".process-head").click()');
    await wait('!!document.querySelector("[data-find=run-stopped]") && !!document.querySelector("[data-find=run-failed]")');
    // A failure's figures in the soft fault ink (is-fault), never the removal red a diff's counts are in.
    const line = (id: string) => js<{ meta: string; fault: boolean; error: boolean; cancelled: boolean }>(`(s => ({
      meta: s.querySelector('.step-meta').textContent, fault: s.querySelector('.step-meta').classList.contains('is-fault'),
      error: s.classList.contains('is-error'), cancelled: s.classList.contains('is-cancelled'),
    }))(document.querySelector('[data-find=${id}]'))`);
    expect(await line('run-stopped')).toEqual({ meta: 'stopped by you · 1s', fault: false, error: false, cancelled: true });
    expect(await line('run-failed')).toEqual({ meta: 'exit 1 · 1s', fault: true, error: true, cancelled: false });
  });

  it('keeps text, points and pastes after reload and leaves pictures in page memory', async () => {
    await js('fixture.compose("Survive reload"); fixture.attachments()');
    await wait('document.querySelectorAll(".thumb-remove,.pointed-remove").length === 3');
    await browser.open(`${url}?test=${n}&reload=1`);
    await wait('document.querySelector("textarea")?.value === "Survive reload"');
    expect(await js('document.querySelectorAll(".pointed-chip").length')).toBe(2);
    expect(await js('document.querySelectorAll(".thumb-remove").length')).toBe(0);
  });

  it('keeps the original chips when a send is refused by a replaced session', async () => {
    await js('fixture.open("b")');
    await js('fixture.compose("Keep every chip"); fixture.attachments()');
    await wait('document.querySelectorAll(".thumb-remove,.pointed-remove").length === 3');
    await js('fixture.send("replaced")');
    await wait('fixture.getState().session.meta.id === "replacement" && document.querySelector("textarea").value === "Keep every chip"');
    expect(await js('document.querySelectorAll(".thumb-remove,.pointed-remove").length')).toBe(3);
    expect(await js('fixture.sent.length')).toBe(1);
  });

  it.each([1280, 390])('registers old step identities when their turn comes into view at %i px', async (width) => {
    const [w, h] = await js<[number, number]>('[innerWidth, innerHeight]');
    await browser.viewport(width, width === 390 ? 844 : 800);
    onTestFinished(() => browser.viewport(w, h));
    await js(`fixture.views.b.messages.splice(1, 0, {
      id: 'first-read', role: 'assistant', time: 0, turn: 't-0', stop: 'tool_use',
      parts: [{type: 'tool_call', id: 'old-call', name: 'read', input: {paths: ['old.txt']}}]
    }); fixture.open("b")`);
    await wait('document.querySelector("[data-find^=end-b]") && fixture.gap() < 2');
    expect(await js('"step:old-call" in fixture.getFoldState("b").aliases')).toBe(false);
    await js('fixture.showBlock("old-call")');
    await wait('fixture.getFoldState("b").aliases["step:old-call"] === "step:first-read:0"');
    await wait('!!document.querySelector("[data-find=old-call]")');
  });

  it('shows a sibling branch at its tail and keeps the old window for growth and replacement', async () => {
    await js('fixture.scroll(0); fixture.showBlock("user-4")');
    await wait('document.querySelector("[data-find=user-4]") && !document.querySelector("[data-find^=end-a]")');
    await js('fixture.open("b")');
    await wait('document.querySelector("[data-find^=end-b]") && fixture.gap() < 2');

    await js('fixture.scroll(0); fixture.showBlock("user-4")');
    await wait('document.querySelector("[data-find=user-4]") && !document.querySelector("[data-find^=end-b]")');
    await js('fixture.emit({ type: "message.added", sessionId: "b", message: { id: "growth", role: "assistant", time: 1, parts: [{ type: "text", text: "Growing" }] } })');
    await frames();
    expect(await js('!!document.querySelector("[data-find=user-4]")')).toBe(true);
    await js('fixture.emit({ type: "session.replaced", sessionId: "b", replacement: fixture.views.replacement.meta })');
    await wait('fixture.getState().session.meta.id === "replacement"');
    expect(await js('!!document.querySelector("[data-find=user-4]")')).toBe(true);
    expect(await js('!!document.querySelector("[data-find^=end-replacement]")')).toBe(false);
  });

  it('does no changes, context, or outline work while shut and opens without old data', async () => {
    await js('fixture.asks.length = 0; fixture.tab("changes", false); fixture.status("running", 800)');
    await frames();
    expect(await js('fixture.asks.filter(x => x.endsWith("/changes"))')).toEqual([]);
    await js('fixture.tab("context", false); fixture.status("idle", 1200)');
    await frames();
    expect(await js('fixture.asks.filter(x => x.endsWith("/context"))')).toEqual([]);

    await js(`(() => {
      window.measurements = 0;
      const measure = Element.prototype.getBoundingClientRect;
      Element.prototype.getBoundingClientRect = function () {
        if (this.matches('.main .scroll')) window.measurements++;
        return measure.call(this);
      };
      fixture.tab('outline', false);
      fixture.scroll(0);
    })()`);
    await frames();
    expect(await js('window.measurements')).toBe(0);

    await js('fixture.changes("old"); fixture.tab("changes", true)');
    await wait('!!document.querySelector(".restore-head")');
    await js('document.querySelector(".restore-head").click()');
    await wait('document.querySelector(".workpanel").textContent.includes("old.txt")');
    await js('fixture.tab("changes", false)');
    await frames();
    await js('window.releaseChanges = fixture.holdChanges(); fixture.changes("new"); fixture.tab("changes", true)');
    await frames();
    expect(await js('document.querySelector(".workpanel").textContent.includes("old.txt")')).toBe(false);
    await js('window.releaseChanges()');
    await wait('!!document.querySelector(".restore-head")');
    await js('document.querySelector(".restore-head").click()');
    await wait('document.querySelector(".workpanel").textContent.includes("new.txt")');

    await js('fixture.preview(); fixture.tab("preview", true)');
    await wait('!!document.querySelector(".workpanel iframe")');
    await js('window.previewFrame = document.querySelector(".workpanel iframe"); fixture.tab("preview", false)');
    await frames();
    await js('fixture.tab("preview", true)');
    await frames();
    expect(await js('window.previewFrame === document.querySelector(".workpanel iframe")')).toBe(true);
  });

  it.each([1280, 390])('draws step diffs without a restore point and picks up a late checkpoint at %i px', async (width) => {
    const [w, h] = await js<[number, number]>('[innerWidth, innerHeight]');
    await browser.viewport(width, width === 390 ? 844 : 800);
    onTestFinished(() => browser.viewport(w, h));
    await js(`fixture.emit({type: 'message.added', sessionId: 'a', message: {
      id: 'local-result', role: 'user', origin: 'tool', time: 901, turn: 'local',
      parts: [{type: 'tool_result', callId: 'edit-local', name: 'edit', content: 'Edited', display: {kind: 'diff',
        files: [{path: 'local.txt', op: 'add', added: 1, removed: 0, patch: '@@ -0,0 +1 @@\\n+hello'}]}}]
    }}); fixture.turnChanges('local')`);
    await wait('document.querySelector(".changes-body")?.textContent.includes("local.txt")');
    expect(await js('fixture.asks.includes("/sessions/a/changes/local")')).toBe(false);
    await js(`fixture.emit({type:'checkpoint', sessionId:'a', turn:'local', files:['short.txt']})`);
    await wait('document.querySelectorAll(".changes-files button").length === 4');
    expect(await js('fixture.asks.filter(x => x === "/sessions/a/changes/local").length')).toBe(1);
  });

  it('shows every file of a turn, goes to one from the list and opens the runs between hunks once asked', async () => {
    await js('fixture.turnChanges()');
    await wait('document.querySelectorAll(".changes-files button").length === 4');
    expect(await js<string>('document.querySelector(".changes-sum").textContent')).toBe('4 files +3004 −3');
    const ofLong = (q: string) => `document.querySelector('.changes-file[data-change="1"]')${q}`;
    // Two hunks: the first line apart, the 18 between them, nothing known after the last.
    expect(await js<string[]>(`[...${ofLong('.querySelectorAll(".dl-gap")')}].map((g) => g.textContent)`)).toEqual(['1 unchanged line', '18 unchanged lines']);

    await js('document.querySelectorAll(".changes-files button")[1].click()');
    await wait('document.querySelector(".changes-file-link.is-current")?.textContent.includes("long.txt")');
    await frames();
    // At the top of the view, or as near as the end of the list lets it come, and still the one marked.
    const at = await js<{ top: number; height: number; end: boolean }>(`(() => {
      const box = document.querySelector('.changes-scroll');
      return { top: ${ofLong('.getBoundingClientRect().top')} - box.getBoundingClientRect().top, height: box.clientHeight, end: box.scrollTop + box.clientHeight >= box.scrollHeight - 2 };
    })()`);
    if (at.end) expect(at.top).toBeGreaterThanOrEqual(0);
    else expect(Math.abs(at.top)).toBeLessThanOrEqual(1);
    expect(at.top).toBeLessThan(at.height);
    expect(await js<string>('document.querySelector(".changes-file-link.is-current").textContent')).toContain('long.txt');

    // The first run asks for the file with all its lines; the run after the last hunk then opens without asking.
    await js(`[...${ofLong('.querySelectorAll(".dl-gap button")')}].find((b) => b.textContent === '18 unchanged lines').click()`);
    await wait(`[...${ofLong('.querySelectorAll(".dl-row code")')}].some((c) => c.textContent === 'line 15')`);
    expect(await js<string[]>(`[...${ofLong('.querySelectorAll(".dl-gap")')}].map((g) => g.textContent)`)).toEqual(['7 unchanged lines']);
    expect(await js<number>('fixture.asks.filter((a) => a.includes("?file=long.txt")).length')).toBe(1);
    await js(`${ofLong('.querySelector(".dl-gap button")')}.click()`);
    await wait(`[...${ofLong('.querySelectorAll(".dl-row code")')}].some((c) => c.textContent === 'line 40')`);
    expect(await js<number>('fixture.asks.filter((a) => a.includes("?file=")).length')).toBe(1);
    // Every line of the file now, in order on the new side.
    const numbers = await js<number[]>(`[...${ofLong('.querySelectorAll(".dl-row:not(.is-rem) .dl-n:last-of-type")')}].map((n) => Number(n.dataset.n))`);
    expect(numbers).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));

    const media = '.changes-file[data-change="2"]';
    expect(await js(`document.querySelector('${media}').textContent`)).toContain('Binary file: 0 → 7842 bytes');
    expect(await js(`!!document.querySelector('${media} .changes-code, ${media} .changes-count')`)).toBe(false);
    const large = '.changes-file[data-change="3"]';
    expect(await js(`!!document.querySelector('${large} .changes-code')`)).toBe(false);
    await js(`document.querySelector('${large} button').click()`);
    await wait(`!!document.querySelector('${large} .changes-code')`);
    await js(`document.querySelector('${large} button').click()`);
    await wait(`!document.querySelector('${large} .changes-code')`);

    await js('window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))');
    await wait('!document.querySelector(".changes-view")');
  });

  it('keeps a comma-containing option selected, toggles it once, and sends the existing answer format', async () => {
    await js('fixture.question()');
    await wait('document.querySelectorAll(".question .option-label").length === 4');
    const choose = (i: number) => js(`document.querySelectorAll('.question button.option')[${i}].click()`);
    const chosen = () => js<string[]>('Array.from(document.querySelectorAll(".question .is-chosen .option-label"), el => el.textContent)');
    await choose(0);
    await frames();
    expect(await chosen()).toEqual(['Red, blue']);
    await choose(1);
    await choose(0);
    await frames();
    expect(await chosen()).toEqual(['Green']);
    await choose(0);
    await choose(2);
    await frames();
    expect(await chosen()).toEqual(['Red, blue', 'Green', 'Left, right']);
    await js('document.querySelector(".prompt-actions .btn-primary").click()');
    expect(await js('fixture.answered')).toEqual([{ id: 'ask', answers: { 'Colors?': 'Green, Red, blue', 'Direction?': 'Left, right' } }]);
  });

  it('keeps the preview choice by session and never displays the old iframe during a switch', async () => {
    await js('fixture.previewFor("a", ["a-first", "a-chosen"]); fixture.previewFor("b", ["b-first", "b-chosen"]); fixture.tab("preview", true)');
    const page = (name: string) => `document.querySelector('.workpanel iframe')?.src.endsWith('page=${name}')`;
    await wait(page('a-first'));
    await js('document.querySelector(".preview-pages").click()');
    await wait('document.querySelectorAll("[role=menuitemradio]").length >= 2');
    await js('Array.from(document.querySelectorAll("[role=menuitemradio]")).find(el => el.textContent.includes("a-chosen")).click()');
    await wait(page('a-chosen'));

    await js('window.resumePreview = fixture.holdPreview("b"); fixture.open("b")');
    await frames();
    expect(await js('!!document.querySelector(".workpanel iframe")')).toBe(false);
    expect(await js('fixture.asks.filter(path => path.startsWith("/sessions/b/preview"))')).toEqual(['/sessions/b/preview']);
    await js('window.resumePreview()');
    await wait(page('b-first'));
    await js('fixture.open("a")');
    await wait(page('a-chosen'));
  });

  it('opens files and a turn\'s changes as tabs in the side panel, and closing one shows what the panel showed before', async () => {
    const tabs = () => js<string[]>('[...document.querySelectorAll(".workpanel [role=tab]")].map((t) => t.textContent + (t.getAttribute("aria-selected") === "true" ? "*" : ""))');
    const code = 'document.querySelector(".panel-doc .file-view-code")';
    // Opened from a link, which the click took the keys to.
    await js('fixture.tab("outline", true); document.activeElement.blur(); fixture.file("src/app.ts", 300)');
    await wait('!!document.querySelector(".panel-doc .dl-row.is-mark")');
    expect(await tabs()).toEqual(['Changes', 'Preview', 'Outline', 'app.ts*']);
    // At the line it was named at, with the keys in the file.
    expect(await js<number>(`${code}.scrollTop`)).toBeGreaterThan(4000);
    expect(await js(`document.activeElement === ${code}`)).toBe(true);

    // A turn's changes in a tab after it; closed, the file is back where it was left.
    await js(`${code}.scrollTop = 1234`);
    await frames();
    await js('fixture.turnChanges()');
    await wait('document.querySelectorAll(".panel-doc .changes-files button").length === 4');
    expect(await tabs()).toEqual(['Changes', 'Preview', 'Outline', 'app.ts', 'Continued on its own*']);
    await js('document.querySelector(".panel-tab.is-on .tab-close").click()');
    await wait(`!!${code}`);
    await frames();
    expect(await js<number>(`${code}.scrollTop`)).toBe(1234);
    expect(await tabs()).toEqual(['Changes', 'Preview', 'Outline', 'app.ts*']);

    // Escape is the file's only while the keys are in it; closed, the panel shows its own tab again and stays open.
    await js('document.querySelector(".composer textarea").focus(); window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))');
    await frames();
    expect(await js('!!document.querySelector(".panel-doc")')).toBe(true);
    await js(`${code}.focus(); window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))`);
    await wait('!document.querySelector(".panel-doc")');
    expect(await tabs()).toEqual(['Changes', 'Preview', 'Outline*']);
    expect(await js('fixture.getState().ui.panel')).toBe(true);

    // Opened with the panel shut, the panel opens for it and shuts again when it closes. Opened while the composer has
    // the keys, it leaves them there.
    await js('fixture.tab("outline", false); document.querySelector(".composer textarea").focus(); fixture.file("README.md")');
    await wait(`!!${code}`);
    await frames();
    expect(await js('fixture.getState().ui.panel')).toBe(true);
    expect(await js('document.activeElement === document.querySelector(".composer textarea")')).toBe(true);
    await js('document.querySelector(".panel-tab.is-on .tab-close").click()');
    await wait('!document.querySelector(".panel-doc")');
    expect(await js('fixture.getState().ui.panel')).toBe(false);

    // The documents' tabs narrow together before the strip scrolls; past that, the tab picked is brought into view.
    const strip = 'document.querySelector(".workpanel .tab-list")';
    const inView = () =>
      js<boolean>(`(() => { const s = ${strip}.getBoundingClientRect(), r = document.querySelector(".panel-tab.is-on").getBoundingClientRect(); return r.left >= s.left - 1 && r.right <= s.right + 1; })()`);
    await js('document.querySelector(".workpanel").style.width = "620px"; fixture.file("src/conversation-settings.ts"); fixture.file("src/attachment-limits.ts")');
    await wait('document.querySelectorAll(".panel-tab").length === 2');
    await frames();
    // Two at their full width would not fit; narrowed, they do, and nothing scrolls.
    const overAtFull = `(() => { const tabs = [...document.querySelectorAll(".panel-tab")]; for (const t of tabs) t.style.flexShrink = "0"; const over = ${strip}.scrollWidth > ${strip}.clientWidth; for (const t of tabs) t.style.flexShrink = ""; return over; })()`;
    expect(await js(overAtFull)).toBe(true);
    expect(await js(`${strip}.scrollWidth <= ${strip}.clientWidth && ${strip}.scrollLeft === 0`)).toBe(true);
    for (const p of ['a', 'b', 'c', 'd', 'e', 'f']) await js(`fixture.file("src/${p}-module.ts")`);
    await wait('document.querySelectorAll(".panel-tab").length === 8');
    await frames();
    expect(await js(`${strip}.scrollWidth > ${strip}.clientWidth`)).toBe(true);
    await js('document.querySelector(".panel-tab .panel-tab-name").click()');
    await frames();
    expect(await inView()).toBe(true);
    await js('[...document.querySelectorAll(".panel-tab .panel-tab-name")].at(-1).click()');
    await frames();
    expect(await inView()).toBe(true);
    await js('for (const b of [...document.querySelectorAll(".panel-tab .tab-close")]) b.click(); document.querySelector(".workpanel").style.width = ""; fixture.tab("outline", false)');
    await wait('!document.querySelector(".panel-tab")');
  });

  it('glides the panel\'s edge and the conversation as one sheet, from wherever it is, and at once without motion', async () => {
    await browser.open(`${url}?test=${n}&window`);
    // Laid out at rest, the launch over (components/LaunchIntro.tsx): its settle moves the sheet a glide measures.
    await wait('!!document.querySelector(".app.dock-panel:not(.is-launching)")');
    await js('fixture.open("a")');
    await wait('!!document.querySelector(".timeline .answer")');
    type Box = { left: number; right: number; width: number };
    const box = (sel: string) => js<Box>(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { left: r.left, right: r.right, width: r.width }; })()`);
    const glide = () => js<string | undefined>('document.querySelector(".app").dataset.glide');
    const listed = `document.querySelector(".app").getAnimations({ subtree: true }).filter((a) => a.id === "glide")`;
    // A glide's animations as found when it started: held at its end, one is neither going nor in effect, and no
    // longer listed.
    const moves = 'globalThis.__glide';
    // The glide held at a point of its easing, or let run to its end.
    const at = (part: number) => js<number>(`(() => { const a = ${moves}; for (const x of a) { x.pause(); x.currentTime = x.effect.getTiming().duration * ${part}; } return a.length; })()`);
    // The clock of a glide starts once the frame that lays it out is drawn: held before that, it would start again.
    const started = () => wait(`(globalThis.__glide = ${listed}).length > 0 && ${moves}.every((a) => a.playState === 'running')`);
    const finish = async () => {
      await js(`for (const a of ${moves}) a.finish()`);
      await wait('!document.querySelector(".app").dataset.glide');
      await frames();
    };
    // The panel's column starts at the sheet's edge and its margin: the sheet's own, at its new value from the start,
    // and the column's, which makes up the difference on the way.
    const meet = () =>
      js<number>('(() => { const m = document.querySelector(".main"); const c = document.querySelector(".panel-column"); return Math.abs(m.getBoundingClientRect().right + parseFloat(getComputedStyle(m).marginRight) + parseFloat(getComputedStyle(c).marginLeft) - c.getBoundingClientRect().left); })()');
    // Where everything a glide moves is laid out, and where the title bar's search glass is seen.
    const page = () =>
      js<Record<string, Box | null>>(`(() => { const out = {}; for (const sel of [".main", ".panel-column", ".workpanel", ".timeline", ".timeline .answer .md p", ".dock .composer", ".titlebar-tools", ".titlebar-search", ".titlebar-search svg"]) { const el = document.querySelector(sel); const r = el && el.getBoundingClientRect(); out[sel] = r && { left: r.left, right: r.right, width: r.width }; } return out; })()`);
    // Two layouts the same to half a pixel: the motion's last frame and the page as it stays.
    const same = (a: Record<string, Box | null>, b: Record<string, Box | null>) => {
      for (const [sel, r] of Object.entries(a)) {
        if (!r) expect(b[sel], sel).toBeNull();
        else for (const side of ['left', 'right', 'width'] as const) expect(b[sel]?.[side], `${sel} ${side}`).toBeCloseTo(r[side], 0);
      }
    };
    // How many times the page has been laid out.
    await browser['send']('Performance.enable');
    const layouts = async () => ((await browser['send']('Performance.getMetrics')) as { metrics: { name: string; value: number }[] }).metrics.find((x) => x.name === 'LayoutCount')!.value;
    // Nothing in the title bar eases a width: it is laid out once, as it will be.
    const barWidths = () => js<number>(`${moves}.filter((a) => a.effect.target.closest(".titlebar") && a.effect.getKeyframes().some((k) => "width" in k || "paddingLeft" in k)).length`);
    await js('document.documentElement.style.setProperty("--slow", "60000ms")');
    onTestFinished(() => js('document.documentElement.style.removeProperty("--slow")'));
    const wide = await box('.main');
    const wideText = await box('.timeline');
    const wideGlass = await box('.titlebar-search svg');

    // Opened for a turn's changes: at its start the sheet's edge and the title bar are where they were, and the
    // conversation's lines are already at the width they end at, starting where they started.
    await js('fixture.turnChanges()');
    await wait('document.querySelectorAll(".changes-files button").length === 4');
    expect(await glide()).toBe('in');
    await started();
    expect(await at(0)).toBeGreaterThan(2);
    expect(await barWidths()).toBe(0);
    expect((await box('.main')).right).toBeCloseTo(wide.right, 0);
    expect((await box('.titlebar-search svg')).left).toBeCloseTo(wideGlass.left, 0);
    expect((await box('.timeline')).left).toBeCloseTo(wideText.left, 0);
    const held = (await box('.timeline')).width;
    expect(held).toBeLessThan(wideText.width);
    // On the way the edge has moved and nothing has been laid out again; the panel's column starts at the sheet's edge.
    await at(0.05);
    const mid = await box('.main');
    expect(mid.right).toBeLessThan(wide.right - 20);
    expect(await meet()).toBeLessThan(1);
    expect((await box('.timeline')).width).toBe(held);
    const midPanel = await box('.workpanel');

    // Shut on the way in, it goes out from where it was, still showing what it showed.
    await js('document.querySelector(".panel-close").click()');
    await wait('!document.querySelector(".app.has-panel")');
    expect(await glide()).toBe('out');
    await started();
    await at(0);
    expect((await box('.main')).right).toBeCloseTo(mid.right, 0);
    expect((await box('.workpanel')).left).toBeCloseTo(midPanel.left, 0);
    expect(await js('document.querySelectorAll(".workpanel .changes-files button").length')).toBe(4);
    expect((await box('.timeline')).width).toBeCloseTo(wideText.width, 0);
    await at(0.05);
    expect((await box('.main')).right).toBeGreaterThan(mid.right + 10);
    expect(await meet()).toBeLessThan(1);
    // Its last frame is the page as it stays: letting it go moves nothing but the panel, which was out of sight.
    await at(0.999);
    const last = await page();
    await at(1);
    const shut = await page();
    same(last, shut);
    await finish();
    expect({ ...(await page()), '.panel-column': null, '.workpanel': null }).toEqual({ ...shut, '.panel-column': null, '.workpanel': null });
    expect(await box('.main')).toEqual(wide);
    expect((await box('.titlebar-search svg')).left).toBeCloseTo(wideGlass.left, 0);
    expect(await box('.timeline')).toEqual(wideText);
    expect(await js('getComputedStyle(document.querySelector(".workpanel")).display')).toBe('none');
    expect(await js('document.querySelector(".timeline").getAttribute("style") || ""')).toBe('');

    // Opened again and let run: it ends where the layout is, the conversation on its last line, and its last frame
    // is that layout, so letting it go moves nothing.
    await js('fixture.turnChanges()');
    await wait('document.querySelector(".app").dataset.glide === "in"');
    await started();
    const tools = await box('.titlebar-tools');
    await at(0.999);
    const lastOpen = await page();
    await at(1);
    const open = await page();
    same(lastOpen, open);
    expect(open['.titlebar-tools']).toEqual(tools);
    await frames();
    const laid = await layouts();
    await finish();
    expect(await layouts()).toBe(laid);
    expect(await page()).toEqual(open);
    const docked = await box('.main');
    expect(docked.width).toBeLessThan(wide.width);
    expect(await meet()).toBeLessThan(1);
    expect((await box('.timeline')).width).toBe(held);
    expect(await js('fixture.gap()')).toBeLessThanOrEqual(2);

    // A drag is live: the edge follows the pointer, and nothing glides.
    const handle = await box('.resize-handle[data-edge="panel"]');
    const x = handle.left + handle.width / 2;
    const y = 400;
    const mouse = (type: string, px: number, buttons: number, clickCount = 1) => browser['send']('Input.dispatchMouseEvent', { type, x: px, y, buttons, button: 'left', clickCount });
    await mouse('mousePressed', x, 1);
    try {
      for (const dx of [10, 40, 80]) {
        await mouse('mouseMoved', x - dx, 1);
        await frames();
      }
      expect(await glide()).toBeUndefined();
      expect((await box('.main')).right).toBeCloseTo(docked.right - 80, 0);
    } finally {
      await mouse('mouseReleased', x - 80, 0);
    }
    await frames();
    expect((await box('.main')).right).toBeCloseTo(docked.right - 80, 0);

    // A double click on the edge gives the width back, gliding there from where the drag left it.
    const edge = (await box('.resize-handle[data-edge="panel"]')).left + handle.width / 2;
    await mouse('mousePressed', edge, 1);
    await mouse('mouseReleased', edge, 0);
    await mouse('mousePressed', edge, 1, 2);
    await mouse('mouseReleased', edge, 0, 2);
    await wait('document.querySelector(".app").dataset.glide === "resize"');
    await started();
    await at(0);
    expect((await box('.main')).right).toBeCloseTo(docked.right - 80, 0);
    // The panel has its width back at once, against the window's edge.
    expect((await box('.workpanel')).right).toBeCloseTo((await box('.app')).right, 0);
    await at(0.999);
    const lastGiven = await page();
    await at(1);
    const given = await page();
    same(lastGiven, given);
    await frames();
    const laidGiven = await layouts();
    await finish();
    expect(await layouts()).toBe(laidGiven);
    expect(await page()).toEqual(given);
    expect(await box('.main')).toEqual(docked);

    // With less motion asked for, the final layout is drawn at once, both ways: on the next frame, as base.css cuts
    // every transition to nothing then.
    await browser['send']('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    onTestFinished(() => browser['send']('Emulation.setEmulatedMedia', { features: [] }));
    await js('document.querySelector(".panel-close").click()');
    await wait('!document.querySelector(".app.has-panel")');
    expect(await glide()).toBeUndefined();
    await frames();
    expect(await box('.main')).toEqual(wide);
    await js('fixture.turnChanges()');
    await wait('!!document.querySelector(".app.has-panel")');
    expect(await glide()).toBeUndefined();
    await frames();
    expect(await box('.main')).toEqual(docked);
  });

  it('colours a long file once, as it arrives, and not again when it is opened again soon after', async () => {
    const coloured = `!!document.querySelector('.panel-doc .dl-row.is-mark [class*="hljs-"]')`;
    await js('fixture.coloured.length = 0; fixture.file("src/long-module.ts", 1500)');
    await wait(coloured, 12_000);
    // Asked for as the text came, and taken by the view rather than asked for again.
    expect(await js<string[]>('fixture.coloured')).toEqual(['/project/src/long-module.ts']);
    await js('document.querySelector(".panel-tab.is-on .tab-close").click()');
    await wait('!document.querySelector(".panel-doc")');
    // Opened again, it is drawn with the colours it had, and the worker is not asked again.
    await js('fixture.file("src/long-module.ts", 1500)');
    await wait(coloured);
    await js('new Promise(resolve => setTimeout(resolve, 300))');
    expect(await js<string[]>('fixture.coloured')).toEqual(['/project/src/long-module.ts']);
    await js('document.querySelector(".panel-tab.is-on .tab-close").click(); fixture.tab("outline", false)');
    await wait('!document.querySelector(".panel-tab")');
  }, 20_000);

  it('leaves Mermaid source during streaming and draws completed diagrams in the current theme', async () => {
    const text = '```mermaid\ngraph TD\n  A --> B\n```\n\n';
    await js(`fixture.emit({type:'stream.start', sessionId:'a', messageId:'diagram', model:'m'});
      fixture.emit({type:'stream.text', sessionId:'a', messageId:'diagram', index:0, at:0, delta:${JSON.stringify(text)}})`);
    await wait('!!document.querySelector(".is-streaming .mermaid-block code")');
    // The first diagram loads the library. With the old observer it is drawn even though the stream is open.
    await js('new Promise(resolve => setTimeout(resolve, 1500))');
    expect(await js('!!document.querySelector(".is-streaming .mermaid-block svg")')).toBe(false);
    await js(`fixture.emit({type:'stream.text', sessionId:'a', messageId:'diagram', index:0, at:${text.length}, delta:'More words.'})`);
    await wait('document.querySelector(".is-streaming")?.textContent.includes("More words.")');
    expect(await js('!!document.querySelector(".is-streaming .mermaid-block code")')).toBe(true);

    const finish = (id: string) => js(`fixture.emit({type:'message.added', sessionId:'a', message:{
      id:${JSON.stringify(id)}, role:'assistant', time:1234, parts:[{type:'text', text:${JSON.stringify(text + 'More words.')}}]
    }})`);
    await finish('diagram');
    const svg = (id: string) => `document.querySelector('[data-find="${id}:0"] .mermaid-block svg')`;
    await wait(`!!${svg('diagram')}`, 12_000);
    const old = await js<string>(`${svg('diagram')}.id`);
    await js('document.documentElement.dataset.theme = "nightshift"');
    await wait(`${svg('diagram')}.id !== ${JSON.stringify(old)}`, 12_000);
    await finish('diagram-new');
    await wait(`!!${svg('diagram-new')}`, 12_000);
    for (const id of ['diagram', 'diagram-new']) {
      expect(await js(`${svg(id)}.outerHTML.includes(getComputedStyle(document.documentElement).getPropertyValue('--sheet').trim())`)).toBe(true);
    }
  }, 35_000);

  it('waits for delayed tool output without scanning the timeline at every frame', async () => {
    await js(`(() => {
      window.scans = 0;
      const walk = document.createTreeWalker.bind(document);
      document.createTreeWalker = (root, ...args) => {
        if (root instanceof Element && root.matches('[data-find]')) window.scans++;
        return walk(root, ...args);
      };
      window.releaseOutput = fixture.findTool();
    })()`);
    await wait('fixture.asks.includes("/sessions/a/result/slow-tool")');
    // Let the first mutations from opening the tool settle, then watch a quiet stretch of frames.
    await js('new Promise(resolve => setTimeout(resolve, 250))');
    const before = await js<number>('window.scans');
    expect(before).toBeGreaterThan(0);
    await js(`new Promise(resolve => {
      let n = 0;
      const tick = () => ++n === 12 ? resolve(true) : requestAnimationFrame(tick);
      requestAnimationFrame(tick);
    })`);
    expect(await js('window.scans')).toBe(before);
    await js('window.releaseOutput()');
    await wait('CSS.highlights.has("favilla-find-now")');
    expect(await js('Array.from(CSS.highlights.get("favilla-find-now"))[0].toString()')).toBe('the missing phrase');
  });

  it('find opens the paste that holds the match, past where a shown paste is cut', async () => {
    await js('fixture.findPaste()');
    const match = 'Array.from(CSS.highlights.get("favilla-find-now") ?? [])[0]';
    await wait(`(${match})?.toString() === "a beacon at the end"`);
    expect(await js(`(${match}).startContainer.parentElement.closest("[data-find]").dataset.find`)).toBe('pasted-message');
  });

  it('retries a failed remote picture while it stays on screen', async () => {
    await js('window.pics = fixture.pictures(); window.pics.add("picture-one")');
    await wait('document.querySelector("#picture-one").src.startsWith("blob:")');
    expect(await js('window.pics.info.requests')).toBe(2);
    await js('window.pics.stop?.()');
  });

  it('revokes a shared remote object URL only after the last image leaves', async () => {
    await js('window.pics = fixture.pictures(false); window.pics.add("picture-one"); window.pics.add("picture-two")');
    await wait(`document.querySelector('#picture-one').src.startsWith('blob:') &&
      document.querySelector('#picture-one').src === document.querySelector('#picture-two').src`);
    expect(await js('window.pics.info.requests')).toBe(1);
    const url = await js<string>('document.querySelector("#picture-one").src');
    expect(await js('fixture.pictureViewer("picture-one")')).toBe('/api/blob/fixture');
    await js('document.querySelector("#picture-one").remove()');
    await frames();
    expect(await js('window.pics.info.revoked')).toEqual([]);
    await js('document.querySelector("#picture-two").removeAttribute("src")');
    await wait('window.pics.info.revoked.length === 1');
    expect(await js('window.pics.info.revoked')).toEqual([url]);
    await js('window.pics.stop?.()');
  });

  it('uses child events without a polling fetch and reconciles on turn end and reconnect', async () => {
    await js('fixture.child({ type: "tool.start", callId: "c", name: "read", title: "Read", input: {} }); fixture.sheet()');
    await wait('document.querySelector(".childsheet").textContent.includes("Child started")');
    await js('fixture.child({ type: "message.added", message: { id: "child-second", role: "assistant", time: 2, parts: [{ type: "text", text: "Child event" }] } })');
    await wait('document.querySelector(".childsheet").textContent.includes("Child event")');
    await new Promise((resolve) => setTimeout(resolve, 1150));
    expect(await js('fixture.asks.filter(x => x === "/sessions/child").length')).toBe(1);

    await js(`(() => {
      fixture.views.child.messages.push({ id: 'child-second', role: 'assistant', time: 2, parts: [{ type: 'text', text: 'Child event' }] });
      fixture.views.child.messages.push({ id: 'child-final', role: 'assistant', time: 3, parts: [{ type: 'text', text: 'Child finished' }] });
      fixture.child({ type: 'status', status: 'idle' });
      fixture.child({ type: 'turn.end', turn: 't', reason: 'done' });
    })()`);
    await wait('document.querySelector(".childsheet").textContent.includes("Child finished")');
    expect(await js('fixture.asks.filter(x => x === "/sessions/child").length')).toBe(2);
    await js(`(() => {
      fixture.views.child.messages.push({ id: 'child-lost', role: 'assistant', time: 4, parts: [{ type: 'text', text: 'Missed event' }] });
      fixture.reconnect();
    })()`);
    await wait('document.querySelector(".childsheet").textContent.includes("Missed event")');
    expect(await js('fixture.asks.filter(x => x === "/sessions/child").length')).toBe(3);
  });

  it("brings a sub-agent's sheet back to its newest step with the conversation's own Latest button, centred from its entrance's first frame", async () => {
    // The entrance's keyframes and timing are the application's; held at its first frame, the button already stands
    // over the middle of the sheet.
    await js(`import('/src/styles/base.css').then(() => true)`);
    await js(`(() => {
      const hold = document.createElement('style');
      hold.textContent = '.childsheet-latest, .childsheet-latest * { animation-play-state: paused !important }';
      document.head.append(hold);
      for (let i = 0; i < 60; i++) fixture.views.child.messages.push({ id: 'child-step-' + i, role: 'assistant', time: 10 + i, parts: [{ type: 'text', text: 'Child step ' + i }] });
      fixture.sheet();
    })()`);
    await wait('!!document.querySelector(".childsheet")?.textContent.includes("Child step 59")');
    await frames();
    await js(`(() => {
      const s = document.querySelector('.childsheet-body');
      s.dispatchEvent(new WheelEvent('wheel', { deltaY: -600, bubbles: true }));
      s.scrollTop = 0;
      s.dispatchEvent(new Event('scroll'));
    })()`);
    await wait('!!document.querySelector(".childsheet .childsheet-latest .jump")');
    const measure = `(() => {
      const sheet = document.querySelector('.childsheet').getBoundingClientRect();
      const jump = document.querySelector('.childsheet .childsheet-latest .jump');
      const r = jump.getBoundingClientRect();
      return { off: (r.left + r.right) / 2 - (sheet.left + sheet.right) / 2, foot: sheet.bottom - r.bottom, moving: jump.getAnimations().length };
    })()`;
    const first = await js<{ off: number; foot: number; moving: number }>(measure);
    expect(first.moving).toBe(1);
    expect(Math.abs(first.off)).toBeLessThan(0.5);
    expect(await js('document.querySelector(".childsheet .jump").className')).toBe('jump');
    expect(await js('document.querySelector(".childsheet .jump").textContent')).toBe('Latest');
    await js('document.querySelector(".childsheet .jump").getAnimations().forEach((a) => a.finish())');
    const rest = await js<{ off: number; foot: number; moving: number }>(measure);
    expect(Math.abs(rest.off)).toBeLessThan(0.5);
    expect(rest.foot).toBeCloseTo(16, 1);

    await js('document.querySelector(".childsheet .jump").click()');
    await wait('(() => { const s = document.querySelector(".childsheet-body"); return !document.querySelector(".childsheet .jump") && s.scrollHeight - s.scrollTop - s.clientHeight <= 2; })()');
  });

  it('distinguishes cancelled/denied/pending steps, retries failed full-output loads, and scopes sub-agent live streams and paths (Bugs 9, 10, 13)', async () => {
    await js('window.releaseRetry = fixture.seedOutcomes()');
    await wait('!!document.querySelector(".process-head")');
    await js('document.querySelector(".process-head").click()');
    await wait('!!document.querySelector("[data-find=call-cancelled]")');

    // Bug 9: cancelled, denied, and pending steps are visually distinct from tool crashes and strip model instructions.
    expect(await js('document.querySelector("[data-find=call-cancelled]").classList.contains("is-cancelled")')).toBe(true);
    expect(await js('document.querySelector("[data-find=call-cancelled]").classList.contains("is-error")')).toBe(false);
    expect(await js('document.querySelector("[data-find=call-denied]").classList.contains("is-denied")')).toBe(true);
    expect(await js('document.querySelector("[data-find=call-denied]").textContent')).not.toContain("Don't run it");
    expect(await js('document.querySelector("[data-find=call-pending]").classList.contains("is-pending")')).toBe(true);

    // Bug 13: failed useFull load disables button on retry and resolves cleanly.
    await js('document.querySelector("[data-find=retry-tool] .step-head").click()');
    await wait('!!document.querySelector("[data-find=retry-tool] .term-note button")');
    await js('document.querySelector("[data-find=retry-tool] .term-note button").click()');
    await wait('document.querySelector("[data-find=retry-tool] .term-note button")?.textContent.includes("Could not load")');
    await js('document.querySelector("[data-find=retry-tool] .term-note button").click()');
    expect(await js('document.querySelector("[data-find=retry-tool] .term-note button").disabled')).toBe(true);
    await js('window.releaseRetry()');
    await wait('document.querySelector("[data-find=retry-tool] .step-body").textContent.includes("Full loaded log body")');

    // Bug 10: expanding a finished task loads and shows its steps immediately without a second "Show its steps" click.
    await js('document.querySelector("[data-find=call-task] .step-head").click()');
    await wait('document.querySelector("[data-find=call-task] .step-body").textContent.includes("child-only.ts")');

    // Bug 10: ChildSheet resolves relative paths against the child cwd and streams live text + tool progress without polling.
    await js('fixture.openScopedSheet()');
    await wait('!!document.querySelector(".childsheet [data-find=child-read-1]")');
    expect(await js('document.querySelector(".childsheet [data-path]")?.getAttribute("data-path")')).toBe('/child-workspace/src/child-only.ts');
    await js(`(() => {
      fixture.emit({ type: 'subagent', sessionId: 'a', callId: 'call-task', event: { sessionId: 'child-scoped', type: 'stream.start', messageId: 'cm-live', model: 'm' } });
      fixture.emit({ type: 'subagent', sessionId: 'a', callId: 'call-task', event: { sessionId: 'child-scoped', type: 'stream.text', messageId: 'cm-live', index: 0, delta: 'Live child stream words' } });
      fixture.emit({ type: 'subagent', sessionId: 'a', callId: 'call-task', event: { sessionId: 'child-scoped', type: 'tool.start', callId: 'cm-shell', name: 'shell', title: 'echo hi', input: { command: 'echo hi' } } });
      fixture.emit({ type: 'subagent', sessionId: 'a', callId: 'call-task', event: { sessionId: 'child-scoped', type: 'tool.progress', callId: 'cm-shell', chunk: 'live-progress-line\\n' } });
    })()`);
    await wait('document.querySelector(".childsheet").textContent.includes("Live child stream words") && document.querySelector(".childsheet").textContent.includes("live-progress-line")');
    await js('fixture.getState() && document.querySelector(".childsheet button[aria-label]")?.click()');
  });

  it('names each file of a step by its name on the line, each with its own whole path to open, hover and copy', async () => {
    await js('fixture.seedPathSteps()');
    await wait('!!document.querySelector(".timeline .turn-toggle")');
    await js('[...document.querySelectorAll(".timeline .turn-toggle")].at(-1).click()');
    await wait('!!document.querySelector("[data-find=path-batch]")');
    const music = '/elsewhere/next/packages/core/src/music';

    // A read of four files: two names with their lines, the count of the rest, the folder they share; no path made of
    // several joined.
    const batch = await js<{ names: string[]; paths: string[]; tips: string[]; more: string; moreTip: string; dir: string; copy: string; text: string }>(`(() => {
      const head = document.querySelector('[data-find=path-batch] .step-head');
      const files = [...head.querySelectorAll('.path[data-ctx=file]')];
      const more = head.querySelector('.path-more');
      return {
        names: files.map((f) => f.textContent),
        paths: files.map((f) => f.dataset.path),
        tips: files.map((f) => f.dataset.tip),
        more: more?.textContent ?? '',
        moreTip: more?.dataset.tip ?? '',
        dir: head.querySelector('.path-dir')?.textContent ?? '',
        copy: document.querySelector('[data-find=path-batch]').dataset.copy,
        text: head.querySelector('.step-target').textContent,
      };
    })()`);
    expect(batch.names).toEqual(['arrange.ts:1-450', 'voice.ts:1-200']);
    // The space before the folder is the copy separator (.copy-sep): drawn as nothing, there in what is copied.
    expect(batch.text).toBe('arrange.ts:1-450, voice.ts:1-200,+2 /elsewhere/…/music');
    expect(batch.paths).toEqual([`${music}/arrange.ts`, `${music}/voice.ts`]);
    expect(batch.tips).toEqual(batch.paths);
    expect(batch.more).toBe('+2');
    expect(batch.moreTip).toBe(`${music}/mix.ts\n${music}/keys.ts`);
    // The folder starts with that copy separator too.
    expect(batch.dir).toBe(' /elsewhere/…/music');
    expect(batch.copy.split('\n')).toEqual([`${music}/arrange.ts:1-450`, `${music}/voice.ts:1-200`, `${music}/mix.ts`, `${music}/keys.ts`]);
    expect(batch.text).not.toContain('/elsewhere/next/packages');

    // Opened, it lists every file whole, each its own target for the right-click menu.
    await js('document.querySelector("[data-find=path-batch] .step-head").click()');
    await wait('document.querySelectorAll("[data-find=path-batch] .file-list-row").length === 4');
    expect(await js('[...document.querySelectorAll("[data-find=path-batch] .file-list-row")].map((r) => r.dataset.path)')).toEqual(
      ['arrange', 'voice', 'mix', 'keys'].map((n) => `${music}/${n}.ts`),
    );

    // A deep write in the project: the name first, the last two folders faint after it, the whole path at the top.
    const write = await js<{ name: string; dir: string; path: string; tip: string }>(`(() => {
      const head = document.querySelector('[data-find=path-write] .step-head');
      const file = head.querySelector('[data-ctx=file]');
      return { name: file.firstChild.textContent, dir: head.querySelector('.path-dir').textContent, path: file.dataset.path, tip: file.dataset.tip };
    })()`);
    // The folder's text starts with the copy separator. The line cuts the folder short, so the tip says the path, from
    // the project's folder; the menu still has the whole one.
    expect(write).toEqual({ name: '说明.md', dir: ' …/deep/er', path: '/project/packages/web/src/lib/deep/er/说明.md', tip: 'packages/web/src/lib/deep/er/说明.md' });

    // On a short line the folder gives way before the name; the count of the rest stays whole.
    const cramped = await js<{ name: number[]; dir: number[]; more: [number, number] }>(`(async () => {
      const measure = (el) => [el.clientWidth, el.scrollWidth];
      const write = document.querySelector('[data-find=path-write] .step-target');
      const batch = document.querySelector('[data-find=path-batch] .step-target');
      write.style.maxWidth = '13ch';
      batch.style.maxWidth = '12ch';
      await new Promise(requestAnimationFrame);
      const text = document.createRange();
      text.selectNodeContents(write.firstChild);
      const edge = write.getBoundingClientRect().right;
      const out = { name: [text.getBoundingClientRect().right, edge], dir: [write.querySelector('.path-dir').getBoundingClientRect().right, edge], more: measure(batch.querySelector('.path-more')) };
      write.style.maxWidth = batch.style.maxWidth = '';
      return out;
    })()`);
    expect(cramped.name[0]).toBeLessThanOrEqual(cramped.name[1]);
    expect(cramped.dir[0]).toBeGreaterThan(cramped.dir[1]);
    expect(cramped.more[0]).toBeGreaterThanOrEqual(cramped.more[1]);
    expect(cramped.more[0]).toBeGreaterThan(0);

    await js('document.querySelector("[data-find=path-write] .step-head").click()');
    await wait('document.querySelector("[data-find=path-write] .step-fullpath")?.dataset.path === "/project/packages/web/src/lib/deep/er/说明.md"');
    // Read from the project's folder, as every path the interface shows.
    expect(await js('document.querySelector("[data-find=path-write] .step-fullpath").textContent')).toBe('packages/web/src/lib/deep/er/说明.md');

    // A search: what it looked for, then the folder by the same rule.
    const grep = await js<{ what: string; name: string; dir: string; path: string; verb: string }>(`(() => {
      const head = document.querySelector('[data-find=path-grep] .step-head');
      return { verb: head.querySelector('.step-verb').textContent, what: head.querySelector('.step-target').firstChild.textContent, name: head.querySelector('.path').textContent, dir: head.querySelector('.path-dir').textContent, path: head.querySelector('.path').dataset.path };
    })()`);
    expect(grep).toEqual({ verb: 'Search', what: '"readSelector"', name: 'in src', dir: ' packages/core', path: '/project/packages/core/src' });

    // A patch of two files: each its own name and path on the line, each whole above its own diff.
    expect(await js('[...document.querySelectorAll("[data-find=path-patch] .step-head .path")].map((p) => p.dataset.path)')).toEqual(['/project/src/a.ts', '/project/docs/b.md']);
    await js('document.querySelector("[data-find=path-patch] .step-head").click()');
    await wait('document.querySelectorAll("[data-find=path-patch] .diff-path.is-whole").length === 2');
    // Each whole from the project's folder; the menu has the absolute path.
    expect(await js('[...document.querySelectorAll("[data-find=path-patch] .diff-path")].map((p) => p.textContent.trim())')).toEqual(['src/a.ts', 'docs/b.md']);
    expect(await js('!!document.querySelector("[data-find=path-patch] .step-fullpaths")')).toBe(false);
  });

  it('anchors scroll on fold toggle near bottom, reveals 4-layer Ctrl+F matches in one pass, keeps settled failure color, and preserves 1->2 step + parallel state (Bugs 1b, 2, 4, 6, 7, 8, 12, 14)', async () => {
    await js('fixture.seedToolchainBugs()');
    // Both turns have ended, the session idle: each folds into its line above its answer.
    await wait('document.querySelectorAll(".timeline .turn-toggle").length >= 2');

    // Bug 4: settled .process-failed keeps its fault ink (not muted --ink-3)
    const colors = await js<{ failed: string; ink3: string }>(`(() => {
      const pf = document.querySelector('.process-failed');
      const probe = document.createElement('span');
      probe.style.color = 'var(--ink-3)';
      document.body.append(probe);
      const ink3 = getComputedStyle(probe).color;
      probe.remove();
      return { failed: getComputedStyle(pf).color, ink3 };
    })()`);
    expect(colors.failed).not.toBe(colors.ink3);

    // Bug 6: scroll to the very bottom so useFollow is following, then open the tail turn's 20 steps from its line.
    // The line's viewport top must stay anchored instead of snapping scrollTop to scrollHeight!
    await js('(() => { const s = document.querySelector(".main .scroll"); s.scrollTop = s.scrollHeight; s.dispatchEvent(new Event("scroll")); })()');
    await frames();
    const topBefore = await js<number>('(() => { const heads = document.querySelectorAll(".timeline .turn-toggle"); const h = heads[heads.length - 1]; const t = h.getBoundingClientRect().top; h.click(); return t; })()');
    await frames();
    const topAfter = await js<number>('(() => { const heads = document.querySelectorAll(".timeline .turn-toggle"); return heads[heads.length - 1].getBoundingClientRect().top; })()');
    expect(Math.abs(topAfter - topBefore)).toBeLessThan(6);
    await wait('document.querySelectorAll(".timeline [data-find^=tail-step-]").length === 20');

    // Bug 2: switching to session 'b' and back to 'a' preserves the manually opened tail turn!
    await js('fixture.open("b")');
    await wait('document.body.textContent.includes("End of B")');
    await js('fixture.open("a")');
    await wait('document.querySelectorAll(".timeline [data-find^=tail-step-]").length === 20');

    // Bug 7: 4-layer nested Ctrl+F reveal (WorkFold -> ProcessGroup -> LookGroup -> nested-grep ToolEntry) mounts and highlights!
    await js('fixture.findNested()');
    await wait('Array.from(CSS.highlights.get("favilla-find-now") ?? [])[0]?.toString() === "deeply nested beacon"');

    // Bug 12: an opened look lays its steps on the rail it stands on (their marks in its mark column, no indent and
    // no second line of their own), the opened turn has one rail, and .step-caret sits in grid column 5.
    const layoutChecks = await js<{ lookPad: number; lookBorder: number; headIcon: number; innerIcon: number; caretCol: string; rails: number }>(`(() => {
      document.querySelector('[data-find="settled-diff"] .step-head').click();
      const lookSteps = document.querySelector('.look-steps');
      const look = lookSteps.closest('.look-run');
      const caret = document.querySelector('.step-caret');
      const body = look.closest('.work-body');
      // Lines drawn down the rail inside the opened turn: its own, and any a run or a look would draw of its own.
      const rails = [body, ...body.querySelectorAll('.process, .look-steps')].filter((el) => {
        const before = getComputedStyle(el, '::before');
        return (!['none', 'normal'].includes(before.content) && before.position === 'absolute' && parseFloat(before.width) === 1) || parseFloat(getComputedStyle(el).borderLeftWidth) > 0;
      }).length;
      return {
        lookPad: parseFloat(getComputedStyle(lookSteps).paddingLeft),
        lookBorder: parseFloat(getComputedStyle(lookSteps).borderLeftWidth),
        headIcon: look.querySelector('.look-head .step-icon').getBoundingClientRect().left,
        innerIcon: lookSteps.querySelector('.step-icon').getBoundingClientRect().left,
        caretCol: getComputedStyle(caret).gridColumnStart,
        rails,
      };
    })()`);
    expect(layoutChecks.lookPad).toBe(0);
    expect(layoutChecks.lookBorder).toBe(0);
    expect(Math.abs(layoutChecks.innerIcon - layoutChecks.headIcon)).toBeLessThan(0.5);
    expect(layoutChecks.rails).toBe(1);
    expect(layoutChecks.caretCol).toBe('5');
    // One file's change is named by the step's own line, so its rows come without a header of their own; the lines it
    // changed stand out from the code around them.
    await wait(`!!document.querySelector('[data-find="settled-diff"] .dl-row.is-ins')`);
    const diffCheck = await js<{ header: boolean; insBg: string; boxBg: string }>(`(() => {
      const step = document.querySelector('[data-find="settled-diff"]');
      return {
        header: !!step.querySelector('.diff-name'),
        insBg: getComputedStyle(step.querySelector('.dl-row.is-ins')).backgroundColor,
        boxBg: getComputedStyle(step.querySelector('.dl-box')).backgroundColor,
      };
    })()`);
    expect(diffCheck.header).toBe(false);
    expect(diffCheck.insBg).not.toBe(diffCheck.boxBg);

    // Bug 1b & Bug 8: manually open single live step 'live-1', then add parallel step 'live-2'.
    // 'live-1' stays open across the 1 -> 2 step transition, and ProcessLine shows 'Running 2 steps' + both commands!
    await js('window.addSecondLive = fixture.seedSingleStepThenSecond()');
    await wait('!!document.querySelector("[data-find=live-1]")');
    await js('document.querySelector("[data-find=live-1] .step-head").click()');
    await wait('document.querySelector("[data-find=live-1]").classList.contains("is-open")');
    await js('window.addSecondLive()');
    await wait('!!document.querySelector("[data-find=live-2]")');
    expect(await js('document.querySelector("[data-find=live-1]").classList.contains("is-open")')).toBe(true);
    const liveHeadText = await js<string>('(() => { const heads = document.querySelectorAll(".timeline .process-head"); return heads[heads.length - 1].textContent || ""; })()');
    expect(liveHeadText).toContain('Running 2 steps');
    expect(liveHeadText).toContain('npm run build');
    expect(liveHeadText).toContain('npm run lint');
  });

  it('absorbs auto-fold shrinkage without scroll bounce, releases immediately on tiny upward wheel, keeps .jump shift-free, and isolates inner terminal wheel', async () => {
    await js('window.fsCtl = fixture.seedFollowScenario()');
    await wait('!!document.querySelector("[data-find=fs-shell-1] .step-tail")');
    await frames();

    // 1) At bottom: folding LiveTail + 2 steps into 1 ProcessLine shrinks natural height, but --follow-runway keeps visible messages steady (no downward clamp bounce).
    const beforeShrink = await js<{ top: number; userTop: number }>(`(() => {
      const s = document.querySelector('.main .scroll');
      const cards = document.querySelectorAll('.turn-user');
      return { top: s.scrollTop, userTop: cards[cards.length - 1].getBoundingClientRect().top };
    })()`);
    expect(beforeShrink.top).toBeGreaterThan(50);

    await js('window.fsCtl.foldIntoProcess()');
    await frames();
    const afterShrink = await js<{ top: number; userTop: number; runway: number }>(`(() => {
      const s = document.querySelector('.main .scroll');
      const rw = document.querySelector('.follow-runway');
      const cards = document.querySelectorAll('.turn-user');
      return {
        top: s.scrollTop,
        userTop: cards[cards.length - 1].getBoundingClientRect().top,
        runway: rw ? rw.offsetHeight : 0,
      };
    })()`);
    expect(Math.abs(afterShrink.top - beforeShrink.top)).toBeLessThan(2);
    expect(Math.abs(afterShrink.userTop - beforeShrink.userTop)).toBeLessThan(2);
    expect(afterShrink.runway).toBeGreaterThan(0);

    // Growing new streamed prose consumes the runway smoothly back to empty.
    await js('window.fsCtl.appendAnswer("Line 1 of answer\\n\\nLine 2 of answer\\n\\nLine 3 of answer\\n\\nLine 4 of answer\\n\\nLine 5 of answer")');
    await frames();
    expect(await js<number>('document.querySelector(".follow-runway")?.offsetHeight ?? 0')).toBe(0);

    // 2) Tiny upward wheel (-1.5px within AT_END=24px) releases follow immediately and incoming stream chunks never yank back down.
    const released = await js<{ before: number; afterWheel: number }>(`(() => {
      const s = document.querySelector('.main .scroll');
      const before = s.scrollTop;
      s.dispatchEvent(new WheelEvent('wheel', { deltaY: -1.5, bubbles: true }));
      s.scrollTop = before - 2;
      s.dispatchEvent(new Event('scroll'));
      return { before, afterWheel: s.scrollTop };
    })()`);
    await js('window.fsCtl.appendAnswer("Line 1\\n\\nLine 2\\n\\nLine 3\\n\\nLine 4\\n\\nLine 5\\n\\nLine 6\\n\\nLine 7\\n\\nLine 8")');
    await frames();
    const afterStreamWhileReleased = await js<number>('document.querySelector(".main .scroll").scrollTop');
    expect(Math.abs(afterStreamWhileReleased - released.afterWheel)).toBeLessThan(2);

    // 3) Scrolling >120px up while live shows .jump with 0px timeline height shift and hysteresis; clicking .jump glides back to bottom.
    const jumpCheck = await js<{ timelineBefore: number; timelineWithJump: number; hasJumpAt140: boolean }>(`(async () => {
      const s = document.querySelector('.main .scroll');
      const tl = document.querySelector('.timeline');
      s.scrollTop = s.scrollHeight;
      s.dispatchEvent(new Event('scroll'));
      await new Promise(requestAnimationFrame);
      const timelineBefore = tl.offsetHeight;
      s.dispatchEvent(new WheelEvent('wheel', { deltaY: -140, bubbles: true }));
      s.scrollTop = Math.max(0, s.scrollHeight - s.clientHeight - 140);
      s.dispatchEvent(new Event('scroll'));
      await new Promise(requestAnimationFrame);
      return {
        timelineBefore,
        timelineWithJump: tl.offsetHeight,
        hasJumpAt140: !!document.querySelector('.jump'),
      };
    })()`);
    expect(jumpCheck.hasJumpAt140).toBe(true);
    expect(jumpCheck.timelineWithJump).toBe(jumpCheck.timelineBefore);

    // Hysteresis: moving down to gap=80px (above LIVE_AWAY_EXIT=48px) keeps .jump mounted without flickering off.
    await js(`(() => {
      const s = document.querySelector('.main .scroll');
      s.scrollTop = Math.max(0, s.scrollHeight - s.clientHeight - 80);
      s.dispatchEvent(new Event('scroll'));
    })()`);
    await frames();
    expect(await js<boolean>('!!document.querySelector(".jump")')).toBe(true);

    // Clicking .jump hides it immediately and returns to the bottom.
    await js('document.querySelector(".jump").click()');
    await wait('(() => { const s = document.querySelector(".main .scroll"); return !document.querySelector(".jump") && s.scrollHeight - s.scrollTop - s.clientHeight <= 2; })()');

    // 4) Inner <Terminal follow> appends spans incrementally without rebuilding earlier DOM nodes and isolates inner wheel from outer timeline.
    await js('window.fsCtl.startTallLiveShell()');
    await wait('!!document.querySelector("[data-find=fs-tall-shell]")');
    await js('document.querySelector("[data-find=fs-tall-shell] .step-head").click()');
    await wait('!!document.querySelector("[data-find=fs-tall-shell] .terminal")');
    await frames();
    // Re-pin outer scroll after manual fold anchor opened the terminal.
    await js('(() => { const s = document.querySelector(".main .scroll"); s.scrollTop = s.scrollHeight; s.dispatchEvent(new Event("scroll")); })()');
    await frames();

    await js('window.__firstTermSpan = document.querySelector("[data-find=fs-tall-shell] .terminal span")');
    await js('window.fsCtl.appendTallShell("\\x1b[36m[chunk 32]\\x1b[0m extra line A\\n[chunk 33] extra line B\\n")');
    await frames();
    const termState = await js<{ sameFirstNode: boolean; innerAtEnd: boolean }>(`(() => {
      const term = document.querySelector('[data-find=fs-tall-shell] .terminal');
      return {
        sameFirstNode: term.querySelector('span') === window.__firstTermSpan,
        innerAtEnd: term.scrollHeight - term.scrollTop - term.clientHeight <= 2,
      };
    })()`);
    expect(termState.sameFirstNode).toBe(true);
    expect(termState.innerAtEnd).toBe(true);

    // Wheeling up inside the overflowing .terminal unpins inner terminal ONLY; outer .main .scroll keeps following!
    await js(`(() => {
      const term = document.querySelector('[data-find=fs-tall-shell] .terminal');
      term.dispatchEvent(new WheelEvent('wheel', { deltaY: -60, bubbles: true }));
      term.scrollTop = Math.max(0, term.scrollTop - 60);
      term.dispatchEvent(new Event('scroll'));
    })()`);
    await frames();
    const outerBeforeMore = await js<number>('document.querySelector(".main .scroll").scrollTop');
    await js('window.fsCtl.appendAnswer("Line 1\\n\\nLine 2\\n\\nLine 3\\n\\nLine 4\\n\\nLine 5\\n\\nLine 6\\n\\nLine 7\\n\\nLine 8\\n\\nLine 9\\n\\nLine 10\\n\\nLine 11\\n\\nLine 12")');
    await frames();
    const outerGapAfter = await js<number>('(() => { const s = document.querySelector(".main .scroll"); return s.scrollHeight - s.scrollTop - s.clientHeight; })()');
    const outerAfterMore = await js<number>('document.querySelector(".main .scroll").scrollTop');
    expect(outerAfterMore).toBeGreaterThan(outerBeforeMore);
    expect(outerGapAfter).toBeLessThanOrEqual(2);

    // 5) Widening the scroll container (e.g. closing sidebar/panel) unwraps lines without injecting fake --follow-runway.
    await js(`(() => {
      const s = document.querySelector('.main .scroll');
      s.style.width = '260px';
    })()`);
    await frames();
    await js(`(() => {
      const s = document.querySelector('.main .scroll');
      s.style.width = '';
    })()`);
    await frames();
    expect(await js<number>('document.querySelector(".follow-runway")?.offsetHeight ?? 0')).toBe(0);
  });
});
