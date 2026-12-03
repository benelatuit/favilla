import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type ViteDevServer } from 'vite';
import { BrowserSession, findBrowser } from '../../core/src/tools/browser';
import { ATTACHED } from '../../core/src/prompt/attached';
import { ComposerBar, queuedEdit, QueuedRow, sendKey } from '../src/components/Composer';
import { renderTimelineItem } from '../src/components/timeline/WorkFold';
import { translate } from '../src/lib/i18n';
import { actions, getState, setState } from '../src/lib/store';
import type { SessionView } from '../src/lib/types';
import { readStyles } from './styles';

const mock = vi.hoisted(() => ({ api: vi.fn() }));
// The api module and the store import each other, so the stand-in names what the page imports from it.
vi.mock('../src/lib/api', () => ({
  api: mock.api,
  ApiError: class ApiError extends Error {},
  blobUrl: (blob: string) => `/api/blob/${blob}`,
  connectEvents: () => () => {},
  fileToImage: async () => null,
  pictureData: async () => '',
}));

const POINTED = '<element selector="button.save" tag="button">Save</element>';
const en = (key: string) => key;

const session = (queued: SessionView['queued'] = []): SessionView =>
  ({ meta: { id: 's1', cwd: '/project', provider: 'alpha', model: 'one', mode: 'build' }, messages: [], status: 'running', queued }) as unknown as SessionView;

// ── the store: interrupt, steer, edit in place ─────────────────────────────

describe('the store’s ways into a turn at work', () => {
  beforeEach(() => {
    mock.api.mockReset().mockResolvedValue({ ok: true });
    setState({ activeId: 's1', session: session([{ id: 'q1', text: `Bigger${ATTACHED}${POINTED}`, images: 1, at: 1 }, { id: 'q2', text: 'Legend too', images: 0, at: 2 }]) });
  });

  it('sends with interrupt only when asked, and otherwise as before', async () => {
    await actions.send('Use the blue', [], undefined, { interrupt: true });
    await actions.send('Then the legend');
    expect(mock.api.mock.calls.map(([route, init]) => [route, init.body])).toEqual([
      ['/sessions/s1/send', { text: 'Use the blue', images: [], interrupt: true }],
      ['/sessions/s1/send', { text: 'Then the legend', images: [] }],
    ]);
  });

  it('steers a waiting message by its id, or whatever waits, and says when the agent had read it', async () => {
    expect(await actions.steer('q1')).toBe(true);
    expect(await actions.steer()).toBe(true);
    mock.api.mockResolvedValueOnce({ ok: false });
    expect(await actions.steer('q2')).toBe(false);
    expect(mock.api.mock.calls.map(([route, init]) => [route, init.body])).toEqual([
      ['/sessions/s1/steer', { id: 'q1' }],
      ['/sessions/s1/steer', {}],
      ['/sessions/s1/steer', { id: 'q2' }],
    ]);
  });

  it('edits a waiting message in its place, the row showing the new words at once; a refused edit changes nothing', async () => {
    expect(await actions.editQueued('q2', 'Legend and axis')).toBe(true);
    expect(mock.api).toHaveBeenLastCalledWith('/sessions/s1/edit-queued', { body: { id: 'q2', text: 'Legend and axis' } });
    expect(getState().session!.queued!.map((q) => [q.id, q.text, q.images])).toEqual([
      ['q1', `Bigger${ATTACHED}${POINTED}`, 1],
      ['q2', 'Legend and axis', 0],
    ]);
    mock.api.mockResolvedValueOnce({ ok: false });
    expect(await actions.editQueued('q1', 'Smaller')).toBe(false);
    expect(getState().session!.queued![0].text).toBe(`Bigger${ATTACHED}${POINTED}`);
  });
});

// ── keys and words ─────────────────────────────────────────────────────────

describe('the keys of the message box', () => {
  const key = (k: Partial<Parameters<typeof sendKey>[0]>) => ({ key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: false, isComposing: false, ...k });

  it('queues on Enter while the agent works and steers on Ctrl+Enter or Cmd+Enter', () => {
    expect(sendKey(key({}), true)).toEqual({});
    expect(sendKey(key({ ctrlKey: true }), true)).toEqual({ interrupt: true });
    expect(sendKey(key({ metaKey: true }), true)).toEqual({ interrupt: true });
  });

  it('sends plainly on Enter and Ctrl+Enter between turns, and leaves Shift+Enter, other keys and an input method alone', () => {
    expect(sendKey(key({}), false)).toEqual({});
    expect(sendKey(key({ ctrlKey: true }), false)).toEqual({});
    expect(sendKey(key({ shiftKey: true }), true)).toBeNull();
    expect(sendKey(key({ isComposing: true }), true)).toBeNull();
    expect(sendKey(key({ key: 'a' }), true)).toBeNull();
  });

  it('keeps what a waiting message carried under its words when the words are edited', () => {
    expect(queuedEdit(`Bigger${ATTACHED}${POINTED}`, '  Much bigger \n')).toBe(`Much bigger${ATTACHED}${POINTED}`);
    expect(queuedEdit('Legend too', 'Legend and axis')).toBe('Legend and axis');
  });
});

// ── what is drawn ──────────────────────────────────────────────────────────

describe('the composer’s bar and waiting rows, drawn', () => {
  const bar = (busy: boolean, filled: boolean) =>
    renderToStaticMarkup(
      h(ComposerBar, {
        model: 'alpha/one', onPickModel: () => {}, efforts: [], effort: 'medium', mode: 'build', simple: true, busy, working: busy,
        background: 0, stoppable: busy, filled, connection: 'open', onSend: () => {}, onFiles: () => {},
      }),
    );
  const zh = () => setState({ info: { config: { language: 'zh-CN' } } as never });
  beforeEach(() => setState({ info: { config: { language: 'en' } } as never, activeId: 's1', session: session() }));

  it('keeps Stop beside Steer now and the queueing square while the agent works with a message in the box', () => {
    const html = bar(true, true);
    expect(html).toMatch(/class="send is-stop is-paired"[^>]*aria-label="Stop"/);
    expect(html).toMatch(/class="steer-now-btn"[^>]*aria-label="Steer now"[^>]*data-tip="Interrupt current step and steer now \(Ctrl\+Enter\)"[^>]*>Steer now</);
    expect(html).toMatch(/class="send"[^>]*aria-label="Queue"[^>]*data-tip="Send on the agent&#x27;s next step \(Enter\)"/);
    // The order on the row: stop, steer now, the filled square last.
    expect(html.indexOf('is-paired')).toBeLessThan(html.indexOf('steer-now-btn'));
    expect(html.indexOf('steer-now-btn')).toBeLessThan(html.lastIndexOf('class="send"'));
  });

  it('shows Stop alone with an empty box, and Send alone between turns', () => {
    const empty = bar(true, false);
    expect(empty).toContain('class="send is-stop "');
    expect(empty).not.toContain('steer-now-btn');
    expect(empty).not.toContain('class="send"');
    const idle = bar(false, true);
    expect(idle).not.toContain('is-stop');
    expect(idle).not.toContain('steer-now-btn');
    expect(idle).toMatch(/class="send"[^>]*aria-label="Send"[^>]*data-keys="Enter"/);
  });

  it('says it all in Chinese', () => {
    zh();
    const html = bar(true, true);
    expect(html).toContain('>立即插话<');
    expect(html).toContain('打断当前步骤并立即插话 (Ctrl+Enter)');
    expect(html).toContain('当前步骤完成后发送 (Enter)');
    expect(translate('zh-CN', 'Steered')).toBe('中途插话');
    const row = renderToStaticMarkup(h(QueuedRow, { q: { id: 'q1', text: 'Legend too', images: 0, at: 1 }, words: 'Legend too', editing: false, onEdit: () => {}, onTakeBack: () => {} }));
    expect(row).toContain('>立即插话<');
    expect(row).toContain('aria-label="编辑"');
    expect(row).toContain('aria-label="撤回"');
  });

  it('gives each waiting row Steer now, Edit and Take back, and an edited row a field with Save and Cancel', () => {
    const q = { id: 'q1', text: `Bigger${ATTACHED}${POINTED}`, images: 0, at: 1 };
    const row = renderToStaticMarkup(h(QueuedRow, { q, words: 'Bigger', editing: false, onEdit: () => {}, onTakeBack: () => {} }));
    expect(row).toMatch(/class="queued-steer"[^>]*>Steer now</);
    expect(row).toContain('aria-label="Edit"');
    expect(row).toContain('aria-label="Take back"');
    expect(row).not.toContain('Attached by the user');
    const editing = renderToStaticMarkup(h(QueuedRow, { q, words: 'Bigger', editing: true, onEdit: () => {}, onTakeBack: () => {} }));
    expect(editing).toContain('queued-item is-editing');
    expect(editing).toMatch(/<textarea class="queued-edit"/);
    expect(editing).toContain('>Save<');
    expect(editing).toContain('>Cancel<');
  });

  it('marks a message read mid-turn with a ruled note in the margin, and no wash or badge', () => {
    const said = [{ text: 'Use the brand blue', images: [] }];
    setState({ info: { config: { language: 'en' } } as never });
    const html = renderToStaticMarkup(h('div', null, renderTimelineItem({ kind: 'steer', key: 'm1', said }, false, true, undefined, en)));
    expect(html).toMatch(/<div class="turn-user is-steer"[^>]*><span class="steer-label"[^>]*data-tip="Sent while it was working"[^>]*>Steered<\/span>/);
    expect(html).toContain('Use the brand blue');
    zh();
    expect(renderToStaticMarkup(h('div', null, renderTimelineItem({ kind: 'steer', key: 'm1', said }, false, true, undefined, en)))).toContain('>中途插话<');
  });
});

describe('the styles of mid-turn steering', () => {
  const styles = readStyles({ comments: false });
  const all = Object.values(styles).join('\n');
  /** The declarations of every rule whose selector list names `selector` exactly, joined. */
  const rule = (sheet: string, selector: string) =>
    [...sheet.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((m) => m[1].split(',').some((s) => s.trim() === selector)).map((m) => m[2]).join('\n');

  it('has no breathing animation anywhere', () => {
    expect(all).not.toMatch(/@keyframes\s+breathe\b/);
  });

  it('draws the mid-turn note in mono meta type in ink-3, ruled off in the controls’ line, the card without the accent wash', () => {
    const turns = styles['timeline/turns.css'];
    expect(rule(turns, '.steer-label')).toMatch(/font-family:\s*var\(--font-mono\)/);
    expect(rule(turns, '.steer-label')).toMatch(/font-size:\s*var\(--fs-xs\)/);
    expect(rule(turns, '.steer-label')).toMatch(/color:\s*var\(--ink-3\)/);
    expect(rule(turns, '.steer-label::before')).toMatch(/border-top:\s*1px solid var\(--rule-strong\)/);
    expect(rule(turns, '.turn-user.is-steer .user-card')).not.toMatch(/accent/);
  });

  it('shows the waiting rows’ actions under a finger and on a narrow screen, and rounds nothing new into a pill', () => {
    const composer = styles['composer.css'];
    expect(composer).toMatch(/@media \(hover: none\), \(max-width: 640px\)\s*\{\s*\.queued-actions\s*\{\s*opacity:\s*1;/);
    for (const sel of ['.steer-now-btn', '.queued-steer', '.send.is-stop.is-paired', '.queued-edit']) expect(rule(composer, sel), sel).not.toMatch(/999px|border-radius:\s*50%/);
  });
});

// ── in the window ──────────────────────────────────────────────────────────

const executable = findBrowser();
const web = fileURLToPath(new URL('../', import.meta.url));

describe.runIf(!!executable)('steering a turn at work in the window', () => {
  let home: string;
  let vite: ViteDevServer;
  let browser: BrowserSession;
  let url: string;
  let n = 0;
  const js = <T,>(source: string) => browser.evaluate<T>(source);
  const send = (method: string, params: object = {}) => (browser as unknown as { send: (m: string, p: object) => Promise<unknown> }).send(method, params);
  const wait = (source: string, timeout = 4000) => vi.waitFor(async () => expect(await js(source), source).toBeTruthy(), { timeout, interval: 20 });
  const key = async (k: string, code: string, vk: number, modifiers = 0) => {
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: k, code, windowsVirtualKeyCode: vk, modifiers });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk, modifiers });
  };
  const enter = (modifiers = 0) => key('Enter', 'Enter', 13, modifiers);
  const type = (text: string) => send('Input.insertText', { text });
  const click = (selector: string) => js(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const asked = (route: string) => js<{ path: string; body: Record<string, unknown> }[]>(`fixture.asked.filter((a) => a.path === ${JSON.stringify(route)})`);
  const box = '.composer > textarea';
  /** With VITEST_V47_SHOTS set to a folder, the states are saved there as pictures to look at. */
  const shots = process.env.VITEST_V47_SHOTS;
  const shoot = async (name: string, w: number, h: number) => {
    if (!shots) return;
    fs.mkdirSync(shots, { recursive: true });
    fs.writeFileSync(path.join(shots, `${name}.png`), await browser.exportPng(w, h));
  };
  const intoBox = async (text: string) => {
    await js(`document.querySelector(${JSON.stringify(box)}).focus()`);
    await type(text);
    await wait(`document.querySelector(${JSON.stringify(box)}).value === ${JSON.stringify(text)}`);
  };
  const start = async (w: number, h: number, lang: string) => {
    await browser.viewport(w, h, w > 600);
    await browser.open(`${url}?lang=${lang}&layout=${w > 600 ? 'full' : 'simple'}&test=${++n}`);
    await wait('!!window.fixture && !!document.querySelector(".app") && window.fixture.asked.some((a) => a.path === "/ui-state")', 15_000);
    await js('fixture.actions.open("s1")');
    await wait('!!window.fixture && document.querySelectorAll(".queued-item").length === 2 && !!document.querySelector(".is-steer")', 15_000).catch(async (e) => {
      throw new Error(`${e}\n${await js('JSON.stringify({ fx: !!window.fixture, asked: window.fixture?.asked.map((a) => a.path), st: window.fixture && { id: fixture.getState().activeId, q: fixture.getState().session?.queued?.length }, html: document.body.innerHTML.slice(0, 1500) })')}`);
    });
  };

  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-v47-'));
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
              const layout = new URL(req.url, 'http://x').searchParams.get('layout') ?? 'full';
              res.setHeader('Content-Type', 'text/html');
              res.end(
                `<!doctype html><html lang="en"><meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div><script>localStorage.clear(); localStorage.setItem("favilla.narrow-layout", ${JSON.stringify(layout)}); localStorage.setItem("favilla.session", "s1")</script><script type="module" src="/test/v47.fixture.ts"></script>`,
              );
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

  it('queues on Enter, steers on Ctrl+Enter and on Steer now, and keeps Stop in reach while a draft is written', async () => {
    await start(1280, 800, 'en');
    await wait('!!document.querySelector(".composer-bar .send.is-stop:not(.is-paired)") && !document.querySelector(".steer-now-btn")');
    await intoBox('Queue this');
    await wait('!!document.querySelector(".send.is-stop.is-paired") && !!document.querySelector(".steer-now-btn") && !!document.querySelector(".composer-bar .send:not(.is-stop)")');
    expect(await js('document.querySelector(".composer-bar .send:not(.is-stop)").dataset.tip')).toBe("Send on the agent's next step (Enter)");
    await shoot('desktop-busy-filled', 1280, 800);
    await enter();
    await wait(`document.querySelector(${JSON.stringify(box)}).value === ""`);
    await intoBox('Steer by keys');
    await enter(2);
    await wait(`document.querySelector(${JSON.stringify(box)}).value === ""`);
    await intoBox('Steer by the button');
    await click('.steer-now-btn');
    await wait(`document.querySelector(${JSON.stringify(box)}).value === ""`);
    expect((await asked('/sessions/s1/send')).map((a) => a.body)).toEqual([
      { text: 'Queue this', images: [] },
      { text: 'Steer by keys', images: [], interrupt: true },
      { text: 'Steer by the button', images: [], interrupt: true },
    ]);
    // Stop is still there with a draft in the box, and stops.
    await intoBox('Half a thought');
    await click('.send.is-stop.is-paired');
    await wait('fixture.asked.some((a) => a.path === "/sessions/s1/abort")');
    expect(await js(`document.querySelector(${JSON.stringify(box)}).value`)).toBe('Half a thought');
  });

  it('steers, edits in place and takes back a waiting message, its pointed element kept out of the box', async () => {
    await start(1280, 800, 'en');
    await click('.queued-item:nth-child(1) .queued-steer');
    await wait('fixture.asked.some((a) => a.path === "/sessions/s1/steer")');
    expect((await asked('/sessions/s1/steer')).map((a) => a.body)).toEqual([{ id: 'q1' }]);

    // Edit: the words in a field in the row, what was pointed at kept behind them; Enter saves.
    await click('.queued-item:nth-child(2) [aria-label="Edit"]');
    await wait('document.activeElement?.matches(".queued-item.is-editing .queued-edit")');
    expect(await js('document.querySelector(".queued-edit").value')).toBe('Make this one bigger');
    await shoot('desktop-queued-edit', 1280, 800);
    expect(await js('document.querySelectorAll(".queued-item").length')).toBe(2);
    await js('document.querySelector(".queued-edit").select()');
    await type('Make this one much bigger');
    await enter();
    await wait('!document.querySelector(".queued-item.is-editing")');
    expect((await asked('/sessions/s1/edit-queued')).map((a) => a.body)).toEqual([{ id: 'q2', text: `Make this one much bigger${ATTACHED}${POINTED}` }]);
    expect(await js('document.querySelector(".queued-item:nth-child(2) .queued-text").textContent')).toBe('Make this one much bigger');

    // Esc closes an edit without a word sent and without stopping the agent.
    await click('.queued-item:nth-child(1) [aria-label="Edit"]');
    await wait('document.activeElement?.matches(".queued-edit")');
    await type(' and the axis');
    await key('Escape', 'Escape', 27);
    await wait('!document.querySelector(".queued-item.is-editing")');
    expect(await asked('/sessions/s1/edit-queued')).toHaveLength(1);
    expect(await asked('/sessions/s1/abort')).toEqual([]);

    // Take back: the words into the box, the element's markup not.
    await click('.queued-item:nth-child(2) [aria-label="Take back"]');
    await wait(`document.querySelector(${JSON.stringify(box)}).value !== ""`);
    expect((await asked('/sessions/s1/unqueue')).map((a) => a.body)).toEqual([{ id: 'q2' }]);
    expect(await js(`document.querySelector(${JSON.stringify(box)}).value`)).toBe('Make this one much bigger');

    // One the agent has read by now: said so.
    await js('fixture.read("q1")');
    await click('.queued-item:nth-child(1) .queued-steer');
    await wait('[...document.querySelectorAll(".toast")].some((t) => t.textContent.includes("The agent has already read it."))');
  });

  it('fits a phone: the waiting rows’ actions shown, the bar’s buttons apart, nothing wider than the screen, the note in Chinese', async () => {
    await start(390, 844, 'zh-CN');
    const overflow = () => js<boolean>('document.documentElement.scrollWidth <= innerWidth && document.body.scrollWidth <= innerWidth');
    expect(await js('[...document.querySelectorAll(".queued-actions")].every((a) => getComputedStyle(a).opacity === "1")')).toBe(true);
    expect(await js('document.querySelector(".queued-steer").textContent')).toBe('立即插话');
    expect(await js('document.querySelector(".is-steer .steer-label").textContent')).toBe('中途插话');
    await intoBox('换成品牌蓝');
    await wait('!!document.querySelector(".steer-now-btn")');
    expect(await js('document.querySelector(".steer-now-btn").textContent')).toBe('立即插话');
    // The bar's buttons inside the composer, none over another.
    const clash = await js<string[]>(`(() => {
      const plate = document.querySelector('.composer').getBoundingClientRect();
      const parts = [...document.querySelectorAll('.composer-bar > *')].filter((e) => e.getClientRects().length && !e.matches('.composer-fill'));
      const out = [];
      for (const e of parts) {
        const r = e.getBoundingClientRect();
        if (r.left < plate.left - 0.5 || r.right > plate.right + 0.5) out.push('outside ' + e.className);
      }
      for (let i = 0; i < parts.length; i++)
        for (let j = i + 1; j < parts.length; j++) {
          const a = parts[i].getBoundingClientRect(), b = parts[j].getBoundingClientRect();
          if (a.right > b.left + 0.5 && b.right > a.left + 0.5 && a.bottom > b.top + 0.5 && b.bottom > a.top + 0.5) out.push(parts[i].className + ' over ' + parts[j].className);
        }
      return out;
    })()`);
    expect(clash).toEqual([]);
    await shoot('phone-busy-filled', 390, 844);
    expect(await overflow()).toBe(true);
    // An edited row wraps its answers under the field on a phone, inside the screen.
    await click('.queued-item:nth-child(2) [aria-label="编辑"]');
    await wait('!!document.querySelector(".queued-item.is-editing")');
    expect(await overflow()).toBe(true);
    expect(await js('(() => { const r = document.querySelector(".queued-edit-actions").getBoundingClientRect(); return r.right <= innerWidth && r.left >= 0; })()')).toBe(true);
    await shoot('phone-queued-edit', 390, 844);
  });
});
