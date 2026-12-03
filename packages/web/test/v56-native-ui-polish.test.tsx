import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer, type ViteDevServer } from 'vite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BrowserSession, findBrowser } from '../../core/src/tools/browser';
import { readStyles } from './styles';

// The settings pages under test read their data through useView and fold their items through Item (settings/Rows):
// here each page gets its fixture at once and every item is drawn open, so the controls inside it are in the markup.
const views = vi.hoisted(() => new Map<string, unknown>());
let state: Record<string, unknown> = {};
vi.mock('../src/lib/store', async (original) => ({ ...(await original<typeof import('../src/lib/store')>()), useStore: (select: (s: unknown) => unknown) => select(state) }));
// The page's find bar has no server copy of its state; nothing is being found here.
vi.mock('../src/lib/find', async (original) => ({ ...(await original<typeof import('../src/lib/find')>()), useFind: () => null }));
vi.mock('../src/components/settings/Rows', async (original) => {
  const rows = await original<typeof import('../src/components/settings/Rows')>();
  return {
    ...rows,
    useView: (p: string) => ({ view: views.get(p.split('?')[0]) ?? null, error: null, setView: () => {}, reload: () => {} }),
    Item: ({ name, children }: { name: ReactNode; children?: ReactNode }) => createElement('div', { className: 'set-item is-open' }, name, children),
  };
});

const intro = await import('../src/components/LaunchIntro');
const { LaunchCurtain, BootScreen, claimLaunch, getLaunch, launchClasses, noteBootShown, noteGate, resetLaunchIntroForTest } = intro;

const styles = readStyles({ comments: false });
const all = Object.values(styles).join('\n');
const src = path.join(import.meta.dirname, '../src');
const read = (f: string) => fs.readFileSync(path.join(src, f), 'utf8');

/** The declarations of every rule whose selector list names `selector` exactly, joined. */
function rulesFor(sheet: string, selector: string): string {
  return [...sheet.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter((m) => m[1].split(',').some((s) => s.trim().replace(/\s+/g, ' ') === selector))
    .map((m) => m[2])
    .join('\n');
}

/** The body of every `@keyframes name { … }` in the sheets, by name. */
function keyframes(): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of all.matchAll(/@keyframes\s+([\w-]+)\s*\{/g)) {
    let depth = 1;
    let i = m.index! + m[0].length;
    for (; i < all.length && depth; i++) depth += all[i] === '{' ? 1 : all[i] === '}' ? -1 : 0;
    out.set(m[1], all.slice(m.index! + m[0].length, i - 1));
  }
  return out;
}

// ── 1. native-style elimination and token integrity ───────────────────────

describe('the native-style polish', () => {
  it('leaves no undefined token of another design system in any sheet', () => {
    for (const [file, text] of Object.entries(styles)) {
      for (const name of ['line-strong', 'line', 'radius', 'surface', 'bg-subtle', 'fg', 'muted', 'ground', 'danger', 'font-ui']) {
        expect(text, `${file}: --${name}`).not.toMatch(new RegExp(`var\\(--${name}[,)]`));
      }
    }
  });

  it('draws every check box itself, with no accent-color left over', () => {
    const box = rulesFor(styles['controls.css'], "input[type='checkbox']");
    expect(box).toMatch(/appearance:\s*none/);
    expect(box).toContain('border: 1px solid var(--rule-strong)');
    expect(rulesFor(styles['controls.css'], "input[type='checkbox']:checked")).toContain('background: var(--accent)');
    expect(rulesFor(styles['controls.css'], "input[type='checkbox']:focus-visible")).toContain('outline: 1px solid var(--accent-line)');
    for (const f of ['settings.css', 'timeline/turns.css']) expect(styles[f], f).not.toMatch(/accent-color/);
    // The small boxes only set their size: the drawing is the one in controls.css.
    expect(rulesFor(styles['timeline/turns.css'], '.check:not(.set-check) input')).not.toMatch(/appearance/);
    expect(rulesFor(styles['settings.css'], '.preset-entry input')).toMatch(/--tick:\s*9px/);
  });

  it('turns off the browser’s own widgets in base.css and washes a selection in the theme', () => {
    const base = styles['base.css'];
    expect(rulesFor(base, "input[type='number']::-webkit-inner-spin-button")).toMatch(/appearance:\s*none/);
    expect(rulesFor(base, "input[type='number']")).toMatch(/appearance:\s*textfield/);
    expect(rulesFor(base, "input[type='search']::-webkit-search-cancel-button")).toMatch(/display:\s*none/);
    expect(rulesFor(base, 'input:-webkit-autofill')).toMatch(/box-shadow:\s*0 0 0 1000px var\(--sheet\) inset !important/);
    expect(rulesFor(base, 'textarea::-webkit-resizer')).toMatch(/background:\s*transparent/);
    expect(rulesFor(base, '::selection')).toContain('background: var(--selection)');
    const dark = /:root:is\(([^)]*\)[^{]*)\{([^}]*)\}/.exec(base);
    expect(dark?.[1]).toContain("[data-theme='sky-night']");
    expect(dark?.[2]).toContain('--sb-scroll');
    expect(dark?.[2]).toContain('--selection');
  });

  it('gives long fields and the voice editor their own rules', () => {
    expect(rulesFor(styles['controls.css'], '.field textarea:not(.rule-text)')).toMatch(/resize:\s*vertical/);
    for (const s of ['.persona-fields', '.field > .field-label', '.persona-count', '.persona-detail-bar']) expect(rulesFor(styles['settings.css'], s), s).not.toBe('');
  });

  describe('the pages', () => {
    beforeEach(() => {
      views.clear();
      state = { folder: '/project', session: null, ui: {}, info: { basis: 'b', config: { model: 'fixture/large', effort: 'high', subagentModel: '', compactAt: 0.82, windows: [], visions: [], voice: 'natural' } } };
    });

    it('draws the voice editor in the style library as fields with counts, on the app’s own controls', async () => {
      const voice = { id: 'mine', name: 'Mine', builtin: false, description: 'Brief', instructions: 'Short lines.' };
      views.set('/voices', { dir: '/v', active: 'natural', answerFormat: 'natural', voiceWithPersona: 'yield', builtin: [{ id: 'natural', name: 'Natural', builtin: true, description: 'd', instructions: 'i' }], custom: [voice], previewNormal: null, previewWithPersona: null });
      const { StyleSettings } = await import('../src/components/settings/StyleSettings');
      const html = renderToStaticMarkup(createElement(StyleSettings));
      expect(html).toContain('<div class="persona-fields"');
      expect(html).toMatch(/<span class="field-label"><span>[^<]+<\/span><span class="persona-count">5(?:<!-- -->)?\/(?:<!-- -->)?300<\/span>/);
      expect(html).toMatch(/<textarea rows="6" maxLength="8000"/);
      expect(html).toContain('<div class="persona-detail-bar"></div>');
      expect(html).not.toMatch(/style="[^"]*accent-color/);
    });

    it('opens a preset’s prompt on the app’s caret, beside the app’s own check box', async () => {
      const entry = { id: 'e1', name: 'Main', role: 'system', content: 'Be brief.', enabled: true, layer: 'system' };
      views.set('/presets', { folder: '/project', global: { dir: '/p', use: null, items: [{ name: 'House', entries: [entry] }] }, workspace: { dir: '/w', use: { use: 'global' }, items: [] }, active: null });
      const { PresetSettings } = await import('../src/components/settings/PresetSettings');
      const html = renderToStaticMarkup(createElement(PresetSettings));
      const row = /<li class="preset-entry">([\s\S]*?)<\/li>/.exec(html)?.[1] ?? '';
      expect(row).toMatch(/^<input type="checkbox" aria-label="Main" checked=""\/>/);
      expect(row).toMatch(/<summary><svg[^>]*class="preset-entry-caret"/);
      expect(rulesFor(styles['settings.css'], '.preset-entry details[open] > summary .preset-entry-caret')).toContain('transform: rotate(90deg)');
      expect(rulesFor(styles['settings.css'], '.preset-entry summary::marker')).toContain("content: ''");
      expect(rulesFor(styles['settings.css'], '.preset-entry summary::-webkit-details-marker')).toContain('display: none');
    });

    it('types a model’s window into a plain number field', async () => {
      state = { ...state, providers: [{ id: 'fixture', name: 'Fixture', configured: true, state: 'ready', models: [{ ref: 'fixture/large', name: 'Large', contextWindow: 200_000 }] }] };
      const { ModelSettings } = await import('../src/components/settings/ModelSettings');
      const html = renderToStaticMarkup(createElement(ModelSettings));
      expect(html).toMatch(/<input type="number" class="set-input num"/);
      expect(styles['base.css']).toMatch(/input\[type='number'\]::-webkit-outer-spin-button/);
    });

    it('edits a sent message in a long field and the app’s own check box', async () => {
      state = { ...state, session: { meta: { id: 's1' }, messages: [] }, ui: { editing: 'm1' } };
      const { UserCard } = await import('../src/components/timeline/UserCard');
      const m = { id: 'm1', role: 'user', origin: 'user', time: 1, turn: 't1', parts: [{ type: 'text', text: 'Fix the bug' }] };
      const html = renderToStaticMarkup(createElement(UserCard, { m } as never));
      expect(html).toContain('turn-user is-editing');
      expect(html).toMatch(/<textarea[^>]*>Fix the bug<\/textarea>/);
      expect(html).not.toMatch(/accent-color/);
    });
  });
});

// ── 2. the launch ─────────────────────────────────────────────────────────

/** A window to listen on: the page's events and its reduced-motion setting. */
function stubWindow(reduce = false) {
  const target = new EventTarget() as EventTarget & { matchMedia: (q: string) => { matches: boolean } };
  target.matchMedia = (q: string) => ({ matches: reduce && q === '(prefers-reduced-motion: reduce)' });
  vi.stubGlobal('window', target);
  return target;
}

describe('the launch', () => {
  beforeEach(() => {
    resetLaunchIntroForTest();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  });
  afterEach(() => {
    resetLaunchIntroForTest();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  describe('the mark', () => {
    it('never pulses: no breath, no endless motion, no blur in the launch', () => {
      const frames = keyframes();
      for (const name of ['launch-lift', 'launch-side', 'launch-main']) {
        expect(frames.get(name), name).toBeDefined();
        expect(frames.get(name), name).not.toMatch(/filter|blur|box-shadow|color/);
      }
      expect(all).not.toMatch(/@keyframes\s+breathe\b/);
      const launchRules = [...styles['shell.css'].matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((m) => /ember|launch|boot/.test(m[1]));
      expect(launchRules.length).toBeGreaterThan(10);
      for (const [, selector, body] of launchRules) expect(body, selector).not.toMatch(/infinite|alternate|transition/);
      expect(read('components/LaunchIntro.tsx')).not.toMatch(/\bbreathe\b|setInterval|requestAnimationFrame/);
    });

  });

  describe('the boot screen', () => {
    it('shows the mark at once on the sheet, busy, and no picture or spinner', () => {
      const html = renderToStaticMarkup(createElement(BootScreen));
      expect(html).toMatch(/^<div class="boot" aria-busy="true"><div class="boot-stack"><svg class="favilla-mark[^"]*launch-mark"/);
      expect(html).not.toContain('<img');
      expect(html).not.toContain('pen');
      expect(rulesFor(styles['shell.css'], '.boot')).toContain('background: var(--paper)');
      expect(read('App.tsx')).not.toContain('icon.png');
    });

    it('turns the lit mark to its assembly once the ignition is over, with no pen under it', () => {
      expect(intro.BOOT_MOTION_MS).toBe(intro.MARK_IGNITE_MS);
      const source = read('components/LaunchIntro.tsx');
      expect(source).toMatch(/if \(reducedMotion\(\)\) return;\s*const timer = setTimeout\(\(\) => \{\s*startBootMotion\(\);/);
      expect(source).toContain('}, BOOT_MOTION_MS);');
      expect(source).not.toMatch(/<Pen|BOOT_SLOW_MS/);
      expect(rulesFor(styles['shell.css'], '.boot-pen')).toBe('');
    });
  });

  describe('the sheet', () => {
    it('takes no input and is hidden from assistive tech', () => {
      const win = stubWindow();
      // Nothing is drawn with no launch playing.
      expect(renderToStaticMarkup(createElement(LaunchCurtain))).toBe('');
      claimLaunch();
      const html = renderToStaticMarkup(createElement(LaunchCurtain));
      expect(html).toMatch(/^<div class="launch-veil" aria-hidden="true"><svg class="favilla-mark[^"]*launch-mark"/);
      const veil = rulesFor(styles['shell.css'], '.launch-veil');
      expect(veil).toContain('pointer-events: none');
      expect(veil).toContain('position: fixed');
      expect(veil).toContain('inset: 0');
      expect(veil).toContain('background: var(--paper)');
      expect(veil).toContain('z-index: calc(var(--z-tooltip) + 10)');
      win.dispatchEvent(new Event('pointerdown'));
      expect(renderToStaticMarkup(createElement(LaunchCurtain))).toMatch(/^<div class="launch-veil is-lifting is-quick"/);
      vi.advanceTimersByTime(140);
      expect(renderToStaticMarkup(createElement(LaunchCurtain))).toBe('');
      expect(rulesFor(styles['shell.css'], '.launch-veil.is-lifting')).toMatch(/animation:\s*launch-lift 280ms var\(--ease\) both/);
      expect(rulesFor(styles['shell.css'], '.launch-veil.is-lifting.is-quick')).toContain('animation-duration: 120ms');
      expect(keyframes().get('launch-lift')).toMatch(/opacity:\s*0;\s*transform:\s*scale\(0\.988\)/);
    });

    it('settles the sidebar and the vellum under it, and leaves the title bar still', () => {
      const shell = styles['shell.css'];
      expect(rulesFor(shell, '.app.is-launching.dock-sidebar.has-sidebar .sidebar')).toMatch(/dock-left var\(--slow\) var\(--ease\),\s*launch-side 280ms var\(--ease\) both/);
      expect(rulesFor(shell, '.app.is-launching .main')).toMatch(/animation:\s*launch-main 320ms var\(--ease\) both/);
      expect(keyframes().get('launch-side')).toMatch(/opacity:\s*0;\s*transform:\s*translateX\(-6px\)/);
      expect(keyframes().get('launch-main')).toMatch(/transform:\s*translateY\(8px\) scale\(0\.995\)/);
      expect(rulesFor(shell, '.app.is-launch-held .main')).toContain('animation-play-state: paused');
      // Nothing of the launch touches the title bar, and only transform and opacity move.
      expect(shell).not.toMatch(/is-launch[\w-]*[^{}]*\.titlebar/);
      for (const name of ['launch-lift', 'launch-side', 'launch-main']) {
        for (const [, prop] of keyframes().get(name)!.matchAll(/([\w-]+)\s*:/g)) expect(['opacity', 'transform'], `${name}: ${prop}`).toContain(prop);
      }
    });

    it('runs once per page load: strike, lift, then gone', () => {
      stubWindow();
      expect(getLaunch()).toBeNull();
      const first = claimLaunch();
      expect(first).toEqual({ phase: 'strike', quick: false, elapsed: 0 });
      vi.advanceTimersByTime(229);
      expect(getLaunch()?.phase).toBe('strike');
      vi.advanceTimersByTime(1);
      expect(getLaunch()).toEqual({ phase: 'lift', quick: false, elapsed: 0 });
      vi.advanceTimersByTime(329);
      expect(getLaunch()?.phase).toBe('lift');
      vi.advanceTimersByTime(1);
      expect(getLaunch()).toBeNull();
      // A later ready render (a session opened, settings, a theme) claims nothing.
      expect(claimLaunch()).toBeNull();
      vi.advanceTimersByTime(1000);
      expect(getLaunch()).toBeNull();
      resetLaunchIntroForTest();
      expect(claimLaunch()?.phase).toBe('strike');
    });

    it('lifts the sheet at once on an early key or press, and is gone in 140 ms', () => {
      const win = stubWindow();
      claimLaunch();
      vi.advanceTimersByTime(40);
      win.dispatchEvent(new Event('keydown'));
      expect(getLaunch()).toEqual({ phase: 'lift', quick: true, elapsed: 0 });
      vi.advanceTimersByTime(139);
      expect(getLaunch()).not.toBeNull();
      vi.advanceTimersByTime(1);
      expect(getLaunch()).toBeNull();

      resetLaunchIntroForTest();
      claimLaunch();
      win.dispatchEvent(new Event('pointerdown'));
      expect(getLaunch()?.quick).toBe(true);
      vi.advanceTimersByTime(140);
      expect(getLaunch()).toBeNull();
      // Its listeners are gone with it.
      win.dispatchEvent(new Event('keydown'));
      expect(getLaunch()).toBeNull();
    });

    it('lets a key during the lift run the lift out as it is', () => {
      const win = stubWindow();
      claimLaunch();
      vi.advanceTimersByTime(300);
      win.dispatchEvent(new Event('keydown'));
      expect(getLaunch()).toEqual({ phase: 'lift', quick: false, elapsed: 0 });
      vi.advanceTimersByTime(260);
      expect(getLaunch()).toBeNull();
    });

    it('goes straight to the lift after a boot screen that already showed the strike', () => {
      stubWindow();
      noteBootShown();
      vi.advanceTimersByTime(250);
      const launch = claimLaunch();
      expect(launch?.phase).toBe('lift');
      expect(launch?.elapsed).toBeGreaterThanOrEqual(250);
      vi.advanceTimersByTime(330);
      expect(getLaunch()).toBeNull();
    });

    it('carries a short boot screen’s strike on and lifts at 230 ms from its start', () => {
      stubWindow();
      noteBootShown();
      vi.advanceTimersByTime(100);
      noteBootShown(); // a second render of the boot screen keeps the first time
      expect(claimLaunch()).toEqual({ phase: 'strike', quick: false, elapsed: 100 });
      vi.advanceTimersByTime(129);
      expect(getLaunch()?.phase).toBe('strike');
      vi.advanceTimersByTime(1);
      expect(getLaunch()?.phase).toBe('lift');
    });

    it('never outlasts 560 ms after a quick start, nor the longest lock and lift after a slow one', () => {
      expect(intro.LAUNCH_SETTLE_MAX_MS + intro.LAUNCH_HOLD_MS + intro.LAUNCH_LIFT_MS).toBeLessThanOrEqual(intro.LAUNCH_MAX_MS);
      expect(intro.LAUNCH_MAX_MS).toBeLessThanOrEqual(840);
      expect(intro.LAUNCH_STRIKE_MS + intro.LAUNCH_LIFT_MS).toBeLessThanOrEqual(intro.LAUNCH_MAX_MS);
      stubWindow();
      claimLaunch();
      vi.advanceTimersByTime(560);
      expect(getLaunch()).toBeNull();
    });

    it('skips completely with motion reduced', () => {
      stubWindow(true);
      expect(claimLaunch()).toBeNull();
      expect(getLaunch()).toBeNull();
      vi.advanceTimersByTime(1000);
      expect(getLaunch()).toBeNull();
    });

    it('skips after a pairing screen', () => {
      stubWindow();
      noteGate();
      expect(claimLaunch()).toBeNull();
    });

    it('changes the window’s classes in place as it steps on, so the whole window is not drawn again for it', () => {
      stubWindow();
      const on = new Set(['app', 'dock-sidebar']);
      const app = { classList: { toggle: (c: string, force: boolean) => (force ? on.add(c) : on.delete(c)) } };
      vi.stubGlobal('document', { querySelector: (sel: string) => (sel === '.app' ? app : null) });
      const launch = claimLaunch();
      // The first frame takes its classes from the window's own drawing.
      expect(launchClasses(launch)).toEqual(['is-launching', 'is-launch-held']);
      vi.advanceTimersByTime(230);
      expect([...on].sort()).toEqual(['app', 'dock-sidebar', 'is-launching']);
      expect(launchClasses(getLaunch())).toEqual(['is-launching']);
      vi.advanceTimersByTime(330);
      expect([...on].sort()).toEqual(['app', 'dock-sidebar']);
      expect(launchClasses(getLaunch())).toEqual([]);
    });

    it('is wired into the window: the boot screen while loading, the classes and the sheet on the first ready frame', () => {
      const app = read('App.tsx');
      expect(app).toMatch(/if \(loading\) return <BootScreen \/>;/);
      expect(app).toMatch(/const launch = useLaunchIntro\(!loading, gated\);/);
      expect(app).toContain('...launchClasses(launch),');
      expect(app).toMatch(/<WindowLayers \/>\s*<LaunchCurtain \/>\s*<\/div>/);
      // The hook comes before the early returns, so the window's hooks keep their order.
      expect(app.indexOf('useLaunchIntro(')).toBeLessThan(app.indexOf('return <RemoteGate'));
    });
  });
});

// ── 3. the launch in the window ───────────────────────────────────────────

const executable = findBrowser();
const web = fileURLToPath(new URL('../', import.meta.url));

/**
 * Watched in the page from before its first script: each state the window was in while the launch ran, as React
 * committed it, so what the first ready frame held is seen exactly, not as a poll some milliseconds later finds it.
 */
const WATCH = `
  window.__launch = { frames: [], booted: false, veilGone: null, classGone: null, t0: null };
  new MutationObserver(() => {
    const L = window.__launch;
    if (document.querySelector('.boot .launch-mark')) L.booted = true;
    const app = document.querySelector('.app');
    if (!app) return;
    const now = performance.now();
    if (L.t0 === null) L.t0 = now;
    const veil = document.querySelector('.launch-veil');
    // Asked for by the page's address: a key or a press the moment the sheet is first seen, as a user typing at once.
    const early = new URLSearchParams(location.search).get('early');
    if (early && veil && !L.pressed) {
      L.pressed = true;
      window.dispatchEvent(early === 'key' ? new KeyboardEvent('keydown', { key: 'a' }) : new PointerEvent('pointerdown'));
    }
    L.frames.push({ at: now - L.t0, launching: app.classList.contains('is-launching'), held: app.classList.contains('is-launch-held'), veil: veil ? veil.className : null });
    if (!veil && L.veilGone === null && L.frames.some((f) => f.veil)) L.veilGone = now - L.t0;
    if (!app.classList.contains('is-launching') && L.classGone === null && L.frames.some((f) => f.launching)) L.classGone = now - L.t0;
  }).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
`;

describe.runIf(!!executable)('the launch in the window', () => {
  let home: string;
  let vite: ViteDevServer;
  let browser: BrowserSession;
  let url: string;
  let n = 0;
  const js = <T,>(source: string) => browser.evaluate<T>(source);
  const send = (method: string, params: object = {}) => (browser as unknown as { send: (m: string, p: object) => Promise<unknown> }).send(method, params);
  const wait = (source: string, timeout = 4000) => vi.waitFor(async () => expect(await js(source), source).toBeTruthy(), { timeout, interval: 10 });
  type Frame = { at: number; launching: boolean; held: boolean; veil: string | null };
  type Watch = { frames: Frame[]; booted: boolean; veilGone: number | null; classGone: number | null };
  const watched = () => js<Watch>('window.__launch');
  const motion = (value: 'reduce' | 'no-preference') => send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value }] });
  const start = async () => {
    await browser.open(`${url}?test=${++n}`);
    await wait('!!window.fixture && !!document.querySelector(".app")', 15_000);
  };

  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-v56-'));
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
              res.end(
                `<!doctype html><html lang="en"><meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div><script>localStorage.clear(); localStorage.setItem("favilla.session", '"A"'); localStorage.setItem("favilla.layout", '{"sidebar":true,"panel":false}')</script><script type="module" src="/test/v50.fixture.ts"></script>`,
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
    await browser.viewport(1440, 900, true);
    await send('Page.enable');
    await send('Page.addScriptToEvaluateOnNewDocument', { source: WATCH });
  }, 30_000);

  afterAll(async () => {
    const child = browser && (Reflect.get(browser, 'child') as ChildProcess | null);
    const closed = child && child.exitCode === null ? once(child as unknown as NodeJS.EventEmitter, 'close') : null;
    browser?.close();
    await closed;
    await vite?.close();
    if (home) fs.rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  });

  it('lays the window under the sheet on its first ready frame, takes no input there, then leaves nothing behind', async () => {
    await motion('no-preference');
    await start();
    // While the sheet is on: the window is there to use, the pointer reaches it, and the title bar stays still.
    const during = await js<{ veil: boolean; events: string; hit: string; bar: number; barTransform: string; focus: boolean }>(`(() => {
      const veil = document.querySelector('.launch-veil');
      const box = document.querySelector('.main').getBoundingClientRect();
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      const input = document.querySelector('.composer textarea');
      input?.focus();
      return {
        veil: !!veil,
        events: veil ? getComputedStyle(veil).pointerEvents : '',
        hit: hit?.closest('.launch-veil') ? 'veil' : hit?.closest('.main') ? 'main' : String(hit?.className),
        bar: document.querySelector('.titlebar').getAnimations().length,
        barTransform: getComputedStyle(document.querySelector('.titlebar')).transform,
        focus: !!input && document.activeElement === input,
      };
    })()`);
    expect(during.veil).toBe(true);
    expect(during.events).toBe('none');
    expect(during.hit).toBe('main');
    expect(during.bar).toBe(0);
    expect(during.barTransform).toBe('none');
    expect(during.focus).toBe(true);
    await wait('!document.querySelector(".launch-veil") && !document.querySelector(".app.is-launching")', 2000);
    const w = await watched();
    expect(w.booted).toBe(true);
    // The first state with the window in it already had the sheet over it and the launch's class on it.
    expect(w.frames[0].launching).toBe(true);
    expect(w.frames[0].veil).toMatch(/^launch-veil/);
    expect(w.frames.some((f) => f.veil?.includes('is-lifting'))).toBe(true);
    // Gone within the launch's bound (a slow start's mark locks home and holds a beat first), and a frame or two of
    // the page's own clock.
    expect(w.veilGone).not.toBeNull();
    expect(w.veilGone!).toBeLessThanOrEqual(intro.LAUNCH_MAX_MS + 80);
    expect(w.classGone!).toBeLessThanOrEqual(intro.LAUNCH_MAX_MS + 80);
    // No transform or animation of the launch is left on the window.
    const after = await js<{ main: string; side: string; names: string[] }>(`({
      main: getComputedStyle(document.querySelector('.main')).transform,
      side: getComputedStyle(document.querySelector('.sidebar')).transform,
      names: document.getAnimations().map((a) => a.animationName).filter((n) => /launch|ember/.test(n)),
    })`);
    expect(after).toEqual({ main: 'none', side: 'none', names: [] });
    // Another session opened, settings opened: the launch does not come again.
    await js('fixture.actions.open("B")');
    await wait('fixture.getState().activeId === "B"');
    await js('fixture.setUi({ settings: "appearance" })');
    await js('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');
    expect(await js('!!document.querySelector(".launch-veil") || !!document.querySelector(".app.is-launching")')).toBe(false);
  });

  it('lifts the sheet at once for a key or a press right away, and is gone soon after', async () => {
    await motion('no-preference');
    for (const early of ['key', 'press']) {
      await browser.open(`${url}?test=${++n}&early=${early}`);
      await wait('!!window.__launch?.pressed', 15_000);
      await wait('!document.querySelector(".launch-veil") && !document.querySelector(".app.is-launching")', 2000);
      const w = await watched();
      const lifts = w.frames.filter((f) => f.veil?.includes('is-lifting'));
      expect(lifts.length, early).toBeGreaterThan(0);
      expect(lifts.every((f) => f.veil!.includes('is-quick')), early).toBe(true);
      // The short lift: well inside the whole launch's time.
      expect(w.veilGone!, early).toBeLessThan(520);
    }
  });

  it('draws the window straight away, without the sheet, with motion reduced', async () => {
    await motion('reduce');
    await start();
    await js('new Promise((r) => setTimeout(r, 100))');
    const w = await watched();
    expect(w.frames.length).toBeGreaterThan(0);
    expect(w.frames.every((f) => !f.launching && !f.veil)).toBe(true);
    await motion('no-preference');
  });
});
