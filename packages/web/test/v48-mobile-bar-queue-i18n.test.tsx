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
import { editingStill, QueuedHead } from '../src/components/Composer';
import { SessionTitle } from '../src/components/TitleBar';
import { Failed } from '../src/components/timeline/Timeline';
import { composerDraft, draftValue, editComposerDraft } from '../src/lib/composer-draft';
import { loadLanguage, translate } from '../src/lib/i18n';
import { actions, getState, setState } from '../src/lib/store';
import type { SessionView } from '../src/lib/types';
import { readStyles } from './styles';

const mock = vi.hoisted(() => ({ api: vi.fn(), event: (_: unknown) => {} }));
// The api module and the store import each other, so the stand-in names what the page imports from it.
vi.mock('../src/lib/api', () => ({
  api: mock.api,
  ApiError: class ApiError extends Error {},
  blobUrl: (blob: string) => `/api/blob/${blob}`,
  connectEvents: (event: typeof mock.event) => {
    mock.event = event;
    return () => {};
  },
  fileToImage: async () => null,
  pictureData: async () => '',
}));
vi.mock('../src/lib/notify', () => ({ notifyAway: () => {} }));

const POINTED = '<element selector="button.save" tag="button">Save</element>';

const session = (queued: SessionView['queued'] = []): SessionView =>
  ({
    meta: { id: 's1', cwd: '/project', provider: 'alpha', model: 'one', mode: 'build', effort: 'high', title: 'Chart colours' },
    model: { id: 'one', name: 'Alpha One', efforts: [] },
    messages: [],
    status: 'running',
    queued,
  }) as unknown as SessionView;

const lang = (language: string) => setState({ info: { config: { language } } as never });

// ── the phone's bar ────────────────────────────────────────────────────────

describe('the phone’s bar in a session', () => {
  const styles = readStyles({ comments: false });
  /** The declarations of every rule whose selector list names `selector` exactly, joined. */
  const rule = (sheet: string, selector: string) =>
    [...sheet.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((m) => m[1].split(',').some((s) => s.trim() === selector)).map((m) => m[2]).join('\n');

  beforeEach(() => setState({ activeId: 's1', session: session(), connection: 'open' } as never));

  it('draws the title as a button named Rename, its words in their own box so a long one ends in an ellipsis', () => {
    lang('en');
    expect(renderToStaticMarkup(h(SessionTitle))).toBe('<button type="button" class="crumb-title" data-tip="Rename"><span class="crumb-title-text">Chart colours</span></button>');
    lang('zh-CN');
    expect(renderToStaticMarkup(h(SessionTitle))).toContain('data-tip="重命名"');
  });

  it('keeps 6 px between Back and the title, pulls the title under nothing, and makes it 32 px tall', () => {
    const simple = styles['simple.css'];
    expect(rule(simple, '.simple-bar')).toMatch(/gap:\s*6px/);
    const title = rule(simple, '.simple-bar-text .crumb-title');
    expect(title).not.toMatch(/margin(-left)?:\s*-/);
    expect(title).toMatch(/display:\s*inline-flex/);
    expect(title).toMatch(/align-items:\s*center/);
    expect(title).toMatch(/min-height:\s*32px/);
    // The type stays as it was: the body size, and the weight the crumb has everywhere.
    expect(title).toMatch(/font-size:\s*var\(--fs-body\)/);
    expect(title).not.toMatch(/font-weight/);
    expect(rule(simple, '.simple-bar-text .crumb-title-text')).toMatch(/text-overflow:\s*ellipsis/);
    expect(rule(simple, '.simple-back')).toBe('');
  });

  it('has no breathing animation anywhere', () => {
    expect(Object.values(readStyles()).join('\n')).not.toMatch(/brea[t]he/);
  });
});

// ── words ──────────────────────────────────────────────────────────────────

describe('retries, steering and the queue in both Chinese', () => {
  const words: [string, string, string][] = [
    ['The response stalled; retrying.', '响应停滞，正在重试。', '回應停滯，正在重試。'],
    ['The summary response stalled; retrying.', '摘要响应停滞，正在重试。', '摘要回應停滯，正在重試。'],
    ['Connection interrupted; retrying.', '连接中断，正在重试。', '連線中斷，正在重試。'],
    ['The provider is busy or failing; trying again.', '供应商繁忙或暂时异常，正在重试。', '供應商繁忙或暫時異常，正在重試。'],
    ['Rate limit reached; waiting before retrying.', '已达速率限制，等待后重试。', '已達速率限制，等待後重試。'],
    ['Overloaded; waiting before retrying.', '服务过载，等待后重试。', '服務過載，等待後重試。'],
    ['The conversation no longer fits the context window; compacting.', '对话已超出上下文窗口，正在压缩整理。', '對話已超出上下文視窗，正在壓縮整理。'],
    [
      'The gateway timed out twice before the first byte; older tool outputs were trimmed so the retry prefills faster.',
      '网关连续两次首字节超时，已精简早期工具输出以加速重试预填。',
      '閘道連續兩次首字節逾時，已精簡早期工具輸出以加速重試預填。',
    ],
    ['Steer now', '立即插话', '立即插話'],
    ['Queue', '排队', '排入佇列'],
    ['Interrupt current step and redirect immediately', '打断当前步骤并立即转向', '中斷目前步驟並立即轉向'],
    ['Edit queued message', '编辑待发消息', '編輯待發訊息'],
    ['Save', '保存', '儲存'],
    ['Mid-turn steer', '中途插话', '中途插話'],
    ['Steered', '中途插话', '中途插話'],
    ['Interrupted by the user to read a new mid-turn message.', '用户中途插话，已转向处理新消息。', '使用者中途插話，已轉向處理新訊息。'],
    ['Clear all', '全部撤回', '全部撤回'],
  ];

  it('says each in Simplified and in Traditional Chinese', async () => {
    await loadLanguage('zh-TW');
    for (const [en, cn, tw] of words) {
      expect(translate('zh-CN', en), en).toBe(cn);
      expect(translate('zh-TW', en), en).toBe(tw);
    }
    expect(translate('zh-CN', '{n} queued')).toBe('{n} 条待发');
    expect(translate('zh-TW', '{n} queued')).toBe('{n} 則待發');
  });

  it('leaves none of the steering words in English in Traditional Chinese', async () => {
    await loadLanguage('zh-TW');
    for (const en of ['Steer now', 'Interrupt current step and steer now (Ctrl+Enter)', "Send on the agent's next step (Enter)", 'Stop the current step so the agent reads this now', 'The agent has already read it.', 'Take back']) {
      const tw = translate('zh-TW', en);
      expect(tw, en).not.toBe(en);
      expect(tw, en).not.toBe(translate('zh-CN', en));
    }
  });

  it('turns an engine notice into the reader’s language, with its key or without, and leaves a provider’s own words as they came', async () => {
    const meta = { id: 'a', cwd: '/project', title: 'a', updated: 1, model: 'm1' };
    const view = { meta, messages: [], status: 'running', activeStart: 0, turns: [], model: { id: 'm1' }, pending: { permissions: [], questions: [], plans: [] }, live: { draft: null, turnStarted: null, running: [], children: [], background: [] } };
    mock.api.mockReset().mockImplementation(async (route: string) =>
      route === '/info' ? { cwd: '/project', config: { language: 'zh-TW' } } : route.startsWith('/sessions?') ? [{ ...meta, live: null }] : route === '/sessions/a' ? view : [],
    );
    await actions.boot();
    await actions.open('a');
    await loadLanguage('zh-TW');
    const said = () => getState().toasts.map((x) => x.text);
    const send = (e: object) => mock.event({ sessionId: 'a', ...e });
    const gateway = 'The gateway timed out twice before the first byte; older tool outputs were trimmed so the retry prefills faster.';
    send({ type: 'notice', level: 'warn', text: gateway, key: gateway });
    send({ type: 'notice', level: 'warn', text: 'The conversation no longer fits the context window; compacting.' });
    send({ type: 'notice', level: 'warn', text: 'upstream said 502 Bad Gateway' });
    expect(said()).toEqual(expect.arrayContaining(['閘道連續兩次首字節逾時，已精簡早期工具輸出以加速重試預填。', '對話已超出上下文視窗，正在壓縮整理。', 'upstream said 502 Bad Gateway']));
  });

  it('says a turn that ended on a stalled stream in Chinese, and a provider’s own error as it came', () => {
    lang('zh-CN');
    setState({ session: session(), failed: { text: 'The response stalled; retrying.', kind: 'stream_stalled' } } as never);
    setState((s) => ({ session: { ...s.session!, status: 'idle' } }));
    const stalled = renderToStaticMarkup(h(Failed));
    expect(stalled).toContain('<p class="turn-failed-detail mono">响应停滞，正在重试。</p>');
    expect(stalled).not.toContain('The response stalled');
    setState({ failed: { text: 'HTTP 418: the teapot refused', kind: undefined } } as never);
    expect(renderToStaticMarkup(h(Failed))).toContain('HTTP 418: the teapot refused');
    setState({ failed: null });
  });
});

// ── the queue ──────────────────────────────────────────────────────────────

describe('two or more waiting messages', () => {
  const two = [
    { id: 'q1', text: `Bigger${ATTACHED}${POINTED}`, images: 0, at: 1 },
    { id: 'q2', text: 'Legend too', images: 0, at: 2 },
  ];
  const draft = () => draftValue(composerDraft('s1'));

  beforeEach(() => {
    mock.api.mockReset().mockImplementation(async (route: string, init?: { body?: { id?: string } }) => {
      if (route === '/sessions/s1/unqueue') {
        const q = two.find((x) => x.id === init?.body?.id);
        return q ? { ok: true, text: q.text, images: [] } : { ok: false };
      }
      return { ok: true };
    });
    editComposerDraft(composerDraft('s1'), 'text', '');
    setState({ activeId: 's1', session: session(two) });
  });

  it('heads the rows with how many wait and Clear all, in each language', async () => {
    lang('zh-CN');
    const zh = renderToStaticMarkup(h(QueuedHead, { n: 2, clearing: false, onClearAll: () => {} }));
    expect(zh).toMatch(/<div class="queued-head"><span class="queued-count num">2 条待发<\/span><button type="button" class="queued-clear">全部撤回<\/button><\/div>/);
    lang('zh-TW');
    await loadLanguage('zh-TW');
    const tw = renderToStaticMarkup(h(QueuedHead, { n: 3, clearing: false, onClearAll: () => {} }));
    expect(tw).toContain('>3 則待發<');
    expect(tw).toContain('>全部撤回<');
    lang('en');
    const en = renderToStaticMarkup(h(QueuedHead, { n: 2, clearing: true, onClearAll: () => {} }));
    expect(en).toContain('>2 queued<');
    expect(en).toMatch(/class="queued-clear" disabled="">Clear all</);
  });

  it('takes both back, the last first, and puts their words in an empty box in order', async () => {
    expect(await actions.clearAllQueued('s1')).toBe(2);
    expect(mock.api.mock.calls.map(([route, init]) => [route, init.body])).toEqual([
      ['/sessions/s1/unqueue', { id: 'q2' }],
      ['/sessions/s1/unqueue', { id: 'q1' }],
    ]);
    expect(getState().session!.queued).toEqual([]);
    // What was pointed at stays out of the words.
    expect(draft().text).toBe('Bigger\n\nLegend too');
  });

  it('keeps words already in the box as they were, after the ones taken back', async () => {
    editComposerDraft(composerDraft('s1'), 'text', 'My own half sentence');
    expect(await actions.clearAllQueued('s1')).toBe(2);
    expect(draft().text).toBe('Bigger\n\nLegend too\n\nMy own half sentence');
  });

  it('brings back only what the agent had not read, and keeps what came back when the server fails halfway', async () => {
    mock.api.mockImplementationOnce(async () => ({ ok: false }));
    expect(await actions.clearAllQueued('s1')).toBe(1);
    expect(draft().text).toBe('Bigger');
    expect(getState().session!.queued!.map((q) => q.id)).toEqual(['q2']);

    editComposerDraft(composerDraft('s1'), 'text', '');
    setState({ session: session(two) });
    mock.api.mockImplementationOnce(async () => ({ ok: true, text: 'Legend too', images: [] })).mockImplementationOnce(async () => {
      throw new Error('offline');
    });
    await expect(actions.clearAllQueued('s1')).rejects.toThrow('offline');
    expect(draft().text).toBe('Legend too');
  });

  it('closes an edit whose row has gone', () => {
    expect(editingStill('q2', two)).toBe('q2');
    expect(editingStill('q2', [two[0]])).toBeNull();
    expect(editingStill('q2', [])).toBeNull();
    expect(editingStill(null, two)).toBeNull();
  });

  it('rules the head off with a hairline and draws no box, pill or glow around it', () => {
    const composer = readStyles({ comments: false })['composer.css'];
    const head = [...composer.matchAll(/\.queued-head\s*\{([^}]*)\}/g)].map((m) => m[1]).join('\n');
    expect(head).toMatch(/border-bottom:\s*1px solid var\(--rule\)/);
    expect(head).not.toMatch(/border:|border-radius|box-shadow|background/);
    const clear = [...composer.matchAll(/\.queued-clear\s*\{([^}]*)\}/g)].map((m) => m[1]).join('\n');
    expect(clear).not.toMatch(/999px|50%|gradient|box-shadow|animation/);
  });
});

// ── in the window ──────────────────────────────────────────────────────────

const executable = findBrowser();
const web = fileURLToPath(new URL('../', import.meta.url));

describe.runIf(!!executable)('the phone’s bar and the queue in the window', () => {
  let home: string;
  let vite: ViteDevServer;
  let browser: BrowserSession;
  let url: string;
  let n = 0;
  const js = <T,>(source: string) => browser.evaluate<T>(source);
  const send = (method: string, params: object = {}) => (browser as unknown as { send: (m: string, p: object) => Promise<unknown> }).send(method, params);
  const wait = (source: string, timeout = 4000) => vi.waitFor(async () => expect(await js(source), source).toBeTruthy(), { timeout, interval: 20 });
  const click = (selector: string) => js(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const box = '.composer > textarea';
  const start = async (w: number, h: number, language: string) => {
    await browser.viewport(w, h, w > 600);
    await browser.open(`${url}?lang=${language}&layout=${w > 600 ? 'full' : 'simple'}&test=${++n}`);
    await wait('!!window.fixture && !!document.querySelector(".app") && window.fixture.asked.some((a) => a.path === "/ui-state")', 15_000);
    await js('fixture.actions.open("s1")');
    await wait('document.querySelectorAll(".queued-item").length === 2', 15_000);
  };
  /** Every pair of the bar's controls that overlap, and every one under 32 px tall. */
  const barProblems = () =>
    js<string[]>(`(() => {
      const out = [];
      const els = [...document.querySelectorAll('.simple-bar button, .simple-bar input')].filter((e) => e.getClientRects().length);
      const r = els.map((e) => [e.getAttribute('aria-label') || e.textContent.trim(), e.getBoundingClientRect()]);
      for (let i = 0; i < r.length; i++) {
        if (r[i][1].height < 32) out.push('short: ' + r[i][0] + ' ' + r[i][1].height);
        for (let j = i + 1; j < r.length; j++) {
          const a = r[i][1], b = r[j][1];
          const x = Math.min(a.right, b.right) - Math.max(a.left, b.left);
          const y = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
          if (x > 0 && y > 0) out.push('overlap: ' + r[i][0] + ' / ' + r[j][0] + ' ' + x + 'x' + y);
        }
      }
      return out;
    })()`);

  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-v48-'));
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
              // The v47 window: one session at work with two messages waiting.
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

  for (const [w, hgt] of [
    [390, 844],
    [320, 568],
  ] as const) {
    it(`keeps Back and the title apart and the title 32 px tall at ${w}×${hgt}, with a long title too`, async () => {
      await start(w, hgt, 'zh-CN');
      await wait('!!document.querySelector(".simple-bar .simple-back") && !!document.querySelector(".simple-bar .crumb-title")');
      // Back first, the title beside it, each with its name.
      expect(await js('document.querySelector(".simple-bar .simple-back").getAttribute("aria-label")')).toBe('返回');
      expect(await js('document.querySelector(".simple-bar .crumb-title").dataset.tip')).toBe('重命名');
      expect(await js('!!(document.querySelector(".simple-back").compareDocumentPosition(document.querySelector(".simple-bar .crumb-title")) & Node.DOCUMENT_POSITION_FOLLOWING)')).toBe(true);
      expect(await barProblems()).toEqual([]);
      const gap = await js<number>('document.querySelector(".simple-bar .crumb-title").getBoundingClientRect().left - document.querySelector(".simple-back").getBoundingClientRect().right');
      expect(gap).toBeGreaterThanOrEqual(6);
      // A title longer than the bar ends in an ellipsis and still overlaps nothing.
      await js('(() => { const s = fixture.getState().session; fixture.setState({ session: { ...s, meta: { ...s.meta, title: "Rework the chart colours and the legend across every dashboard page" } } }); })()');
      await wait('document.querySelector(".simple-bar .crumb-title-text").textContent.startsWith("Rework")');
      expect(await barProblems()).toEqual([]);
      expect(await js<boolean>('(() => { const t = document.querySelector(".simple-bar .crumb-title-text"); return t.scrollWidth > t.clientWidth; })()')).toBe(true);
      expect(await js<number>('document.querySelector(".simple-bar").getBoundingClientRect().height')).toBe(52);
      // Renaming: the field takes the title's place at the same height.
      await click('.simple-bar .crumb-title');
      await wait('!!document.querySelector(".simple-bar .crumb-input")');
      expect(await barProblems()).toEqual([]);
    });
  }

  it('heads two waiting messages with the count and Clear all, which brings both back into an empty box', async () => {
    await start(390, 844, 'zh-CN');
    expect(await js('document.querySelector(".queued-list > .queued-head .queued-count").textContent')).toBe('2 条待发');
    expect(await js('document.querySelector(".queued-head .queued-clear").textContent')).toBe('全部撤回');
    // The head stands outside the list, so the rows are still its first and second items.
    expect(await js('document.querySelector(".queued > .queued-item:nth-child(1) .queued-text").textContent')).toBe('Also check the legend');
    expect(await js('document.querySelector(".queued-head").getBoundingClientRect().height')).toBeGreaterThanOrEqual(32);
    await click('.queued-clear');
    await wait('!document.querySelector(".queued-list")');
    expect(await js('fixture.asked.filter((a) => a.path === "/sessions/s1/unqueue").map((a) => a.body.id)')).toEqual(['q2', 'q1']);
    await wait(`document.querySelector(${JSON.stringify(box)}).value === "Also check the legend\\n\\nMake this one bigger"`);
  });

  it('shows no head over a single waiting message', async () => {
    await start(1280, 800, 'en');
    await js('(() => { const s = fixture.getState().session; fixture.setState({ session: { ...s, queued: s.queued.slice(0, 1) } }); })()');
    await wait('document.querySelectorAll(".queued-item").length === 1');
    expect(await js('!!document.querySelector(".queued-head")')).toBe(false);
  });

  it('closes an edit when its row goes, so the row does not open in an edit when it comes back', async () => {
    await start(1280, 800, 'en');
    await click('.queued-item:nth-child(2) [aria-label="Edit"]');
    await wait('!!document.querySelector(".queued-item.is-editing")');
    await js('window.__kept = fixture.getState().session.queued');
    await js('(() => { const s = fixture.getState().session; fixture.setState({ session: { ...s, queued: [] } }); })()');
    await wait('!document.querySelector(".queued-item")');
    await js('(() => { const s = fixture.getState().session; fixture.setState({ session: { ...s, queued: window.__kept } }); })()');
    await wait('document.querySelectorAll(".queued-item").length === 2');
    expect(await js('!!document.querySelector(".queued-item.is-editing")')).toBe(false);
  });
});
