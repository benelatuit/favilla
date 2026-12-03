import fs from 'node:fs';
import { pageDiagnostics, type FilmCrop, type FilmPage } from './film-page';
import { diffPngFrames } from './image';
import { FINISH_SCRIPT, pageFacts } from './pageaudit';
import { designReport, MEASURE_SCRIPT, type DesignMeasure } from './design-measure';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import type { ImagePart } from '../types';
import { WebSocket } from 'undici';
import { drainBeforeExit, killChild } from '../util/proc';
import { oneLine } from '../util/text';
import { abortError, sleep } from '../util/async';
import { displayPath, isInside, resolvePath } from '../util/paths';
import { scratchDir } from '../prompt/system';
import { planStroke, type Point, type StrokeAction } from './stroke';
import type { ToolDef } from './types';

import { attachHint, BASE_FLAGS, portFileEndpoint, removeProfile, running, runningEndpoint, sweepStaleProfiles } from './browser-launch';
import { FILE_ORIGIN_ERROR, FIND, KEYS, MODIFIERS, READ, SNAPSHOT, fileOriginNotes, formatElementSnapshot, stripTsForEval, type ElementSnapshotCache } from './browser-dom';
import { actionTarget, confinedBrowserInputs, navigationUrl, type BrowserAction, type BrowserInput, type Target } from './browser-input';
export { attachHint, findBrowser, openFavillaBrowser, runningEndpoint, userBrowserDir } from './browser-launch';
export { stripTsForEval } from './browser-dom';
export { ACTION_KEYS, confinedBrowserInputs, type BrowserAction, type BrowserInput } from './browser-input';

export interface BrowserOptions {
  /** A window on screen instead of a headless browser. */
  visible?: boolean;
  /** A profile kept between sessions (logins survive); without it, a fresh profile per session. */
  profileDir?: string;
  /** Where downloads are saved. */
  downloadDir?: string;
  /**
   * The user's own browser, by its user data folder: the agent attaches to it as it runs (after the user turns on
   * remote debugging at edge://inspect or chrome://inspect), works in tabs of its own with the user's logins, and
   * never starts, closes or reconfigures that browser.
   */
  attachDir?: string;
  softwareGL?: boolean;
}

/** Pixels of a screenshot to one pixel of the page (1× keeps multi-turn vision token cost compact; zoom handles close-ups). */
const SHOT_SCALE = Number(process.env.FAVILLA_SHOT_SCALE ?? 1) || 1;

/** Screens of a page in one look: capped at four so one fullPage call cannot flood multi-turn vision context. */
export const MAX_SCREENS = 4;
/** How long a screen is given to settle after the page scrolls to it. */
const SCREEN_SETTLE_MS = 450;

interface Tab {
  targetId: string;
  sessionId: string;
}

/**
 * A Chrome that stays open for a session, so pages keep their state between calls (a login, an open
 * dialog, a filled form), with its tabs, the dialogs pages open and the files they download. Headless with a
 * fresh profile by default; or a window on screen, and a profile kept between sessions so logins survive.
 * Never the user's own browser profile.
 */
export class BrowserSession {
  private child: ChildProcess | null = null;
  private ws: WebSocket | null = null;
  private tabs: Tab[] = [];
  private current = 0;
  private next = 0;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private loadWaiters: (() => void)[] = [];
  private committedLoaders = new Map<string, string>();
  private loadedLoaders = new Map<string, string>();
  private dir: string | null = null;
  private log: string[] = [];
  private readonly diagnostics = new Map<string, ReturnType<typeof pageDiagnostics>>();
  private hardwareGL?: boolean;
  private filmGL = false;
  private events: string[] = [];
  private downloads = new Map<string, string>();
  private starting: Promise<void> | null = null;
  private profileNote = '';
  /** Working in a browser that was already open (Favilla's browser, with the user's logins): it stays when done. */
  private shared = false;
  /** Tabs this session opened, which are all it closes in a shared browser. */
  private created = new Set<string>();
  /** The size pages are looked at, kept from one call to the next. */
  size = { width: 1280, height: 800 };
  private emulated = false;
  private zooms: ImagePart[] = [];
  /** The button {click, hold: true} keeps pressed until the next action or call. */
  private held: { x: number; y: number; button: 'left' | 'right' } | null = null;
  /** Pixels of the last screenshot to one pixel of the page. */
  private shotScale = 1;
  private lastInspection: {
    url: string;
    facts: Map<string, string[]>;
    snapshot?: ElementSnapshotCache;
  } | null = null;
  private signal?: AbortSignal;
  private generation = 0;

  constructor(
    private readonly executable: string,
    private readonly proxy: string | false,
    private opts: BrowserOptions = {},
  ) {}

  get visible(): boolean {
    return !!this.opts.visible;
  }

  get running(): boolean {
    return !!this.ws && this.tabs.length > 0;
  }

  /** Check before unattended page input or painting. Never try a shared profile, even to see if it is headless. */
  async verifyPrivateHeadless(): Promise<void> {
    if (this.visible || this.opts.attachDir || this.opts.profileDir) throw new Error('A fresh headless browser is required.');
    await this.start();
    const args = this.child?.spawnargs ?? [];
    const profile = this.dir && path.join(this.dir, 'profile');
    if (!profile || this.shared || !args.includes('--headless=new') || !args.includes(`--user-data-dir=${profile}`))
      throw new Error('The browser did not start headless with its own temporary profile.');
    const version = await this.send('Browser.getVersion', {}, false);
    if (!version.userAgent?.includes('HeadlessChrome/')) throw new Error('The browser did not identify itself as headless.');
  }

  /** Cancel this operation's waits, not the user's browser or its other tabs. */
  async withSignal<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    const before = this.signal;
    this.signal = signal;
    try {
      return await run();
    } finally {
      this.signal = before;
    }
  }

  /** Switch between a window and headless; a running browser restarts in the new mode (pages close). */
  setVisible(visible: boolean): boolean {
    if (!!this.opts.visible === visible) return false;
    this.opts = { ...this.opts, visible };
    if (this.ws || this.starting) this.close();
    return true;
  }

  private get sessionId(): string {
    return this.tabs[this.current]?.sessionId ?? '';
  }

  /**
   * One DevTools command. A browser that stops answering, or a connection that drops, must not hold the tool call
   * (and the turn) for ever: each command has a time limit, and a closed connection fails what is still waiting.
   */
  private send(method: string, params: Record<string, unknown> = {}, session: string | false = this.sessionId, limitMs = 90_000, signal: AbortSignal | null | undefined = this.signal): Promise<any> {
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(abortError());
      if (!this.ws) return reject(new Error('the browser is not running'));
      const done = <T,>(f: (v: T) => void) => (v: T) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        this.pending.delete(id);
        f(v);
      };
      const fail = (e: Error) => done(reject)(e);
      const onAbort = () => fail(abortError());
      const timer = setTimeout(() => fail(new Error(`the browser did not answer ${method} within ${Math.round(limitMs / 1000)} s`)), limitMs);
      timer.unref?.();
      this.pending.set(id, { resolve: done(resolve), reject: fail });
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        this.ws.send(JSON.stringify({ id, method, params, ...(session ? { sessionId: session } : {}) }));
      } catch (e) {
        fail(e as Error);
      }
    });
  }

  private note(line: string): void {
    this.log.push(oneLine(line, 300));
    if (this.log.length > 60) this.log.shift();
  }

  /** What the page reported since the last call: console errors and warnings, uncaught exceptions, failed requests. */
  takeLog(): string[] {
    return this.log.splice(0);
  }

  /** Pictures zoom actions took since the last call. */
  takeZooms(): ImagePart[] {
    return this.zooms.splice(0);
  }

  /** Dialogs answered, tabs opened, files downloaded since the last call. */
  takeEvents(): string[] {
    const out = this.events.splice(0);
    if (this.profileNote) out.unshift(this.profileNote), (this.profileNote = '');
    return out;
  }

  async start(): Promise<void> {
    this.signal?.throwIfAborted();
    if (this.starting) return this.starting;
    if (this.ws) return;
    const starting = this.launch();
    this.starting = starting;
    try {
      await starting;
    } catch (e) {
      if (this.starting === starting) this.close();
      throw e;
    }
  }

  private spawnBrowser(profile: string): Promise<string> {
    const visible = !!this.opts.visible;
    // A benchmark runs offline: without this the agent's browser reads the task's fix off its project's page. It replaces
    // the configured proxy, because of two --proxy-server flags the browser takes the last. Local pages still load.
    const proxy = process.env.FAVILLA_WEB_FETCH === 'off' ? 'http://127.0.0.1:9' : this.proxy;
    this.child = spawn(
      this.executable,
      [
        ...(visible ? ['--window-size=1280,900', '--new-window'] : ['--headless=new', '--window-size=1280,900', ...(this.filmGL || this.opts.softwareGL ? ['--enable-webgl', '--ignore-gpu-blocklist'] : ['--disable-gpu']), ...(this.opts.softwareGL ? ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] : []), '--hide-scrollbars', '--mute-audio']),
        ...BASE_FLAGS,
        '--disable-extensions',
        `--user-data-dir=${profile}`,
        ...(proxy ? [`--proxy-server=${proxy}`, '--proxy-bypass-list=<-loopback>;localhost;127.0.0.1'] : []),
        'about:blank',
      ],
      { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: !visible },
    );
    const child = this.child;
    const signal = this.signal;
    return new Promise<string>((resolve, reject) => {
      let buf = '';
      const fail = (e: Error) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        killChild(child);
        reject(e);
      };
      const onAbort = () => fail(abortError());
      const timer = setTimeout(() => fail(new Error('the browser did not start')), 20_000);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
      child.stderr!.on('data', (d) => {
        buf += d;
        const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf);
        if (m) {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          resolve(m[1]);
        }
      });
      child.on('exit', (code) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        reject(new Error(`the browser exited (${code})`));
      });
      child.on('error', fail);
    });
  }

  private async launch(): Promise<void> {
    const signal = this.signal;
    const generation = this.generation;
    const check = () => {
      if (signal?.aborted || generation !== this.generation) throw abortError();
    };
    sweepStaleProfiles();
    let endpoint: string | null;
    if (this.opts.attachDir) {
      // The user's own browser: only ever attached to, never started. The port file is there while remote
      // debugging is on; a browser that turned it on from its inspect page may serve no HTTP, so it is not asked.
      endpoint = (await running(this.opts.attachDir))?.endpoint ?? portFileEndpoint(this.opts.attachDir);
      if (!endpoint) throw new Error(attachHint(/edge/i.test(this.opts.attachDir) ? 'edge' : 'chrome'));
      this.shared = true;
    } else {
      this.dir = fs.mkdtempSync(path.join(os.tmpdir(), `favilla-browser-${process.pid}-${Math.floor(performance.timeOrigin)}-`));
      endpoint = this.opts.profileDir ? await runningEndpoint(this.opts.profileDir) : null;
      // Favilla's browser is already open (the user's window, or another session's): work in tabs of its own there,
      // with the user's logins, and leave the browser running when done.
      this.shared = !!endpoint;
    }
    check();
    const dir = this.dir ?? '';
    if (!endpoint) {
      try {
        endpoint = await this.spawnBrowser(this.opts.profileDir ?? path.join(dir, 'profile'));
      } catch (e) {
        check();
        if (!this.opts.profileDir) throw e;
        // The kept profile is open in a browser Favilla cannot reach: Chrome hands the start over to it and exits.
        this.profileNote = 'The kept browser profile is in use by a browser Favilla cannot reach, so this one started with a fresh profile (no saved logins).';
        endpoint = await this.spawnBrowser(path.join(dir, 'profile'));
      }
    }
    check();
    // Under load the browser can print its address a moment before it takes connections: try again briefly.
    let ws: WebSocket | null = null;
    for (let attempt = 1; !ws; attempt++) {
      const tried = new WebSocket(endpoint);
      const open = await new Promise<boolean>((resolve) => {
        const done = (ok: boolean) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          tried.removeEventListener('open', onOpen);
          tried.removeEventListener('error', onError);
          tried.removeEventListener('close', onError);
          if (!ok) tried.close();
          resolve(ok);
        };
        const onOpen = () => done(true);
        const onError = () => done(false);
        const onAbort = () => done(false);
        const timer = setTimeout(onError, 20_000);
        tried.addEventListener('open', onOpen);
        tried.addEventListener('error', onError);
        tried.addEventListener('close', onError);
        signal?.addEventListener('abort', onAbort, { once: true });
        if (signal?.aborted) onAbort();
      });
      if (signal?.aborted || generation !== this.generation) {
        tried.close();
        throw abortError();
      }
      if (open) ws = tried;
      else if (attempt >= 3) throw new Error(this.opts.attachDir ? attachHint(/edge/i.test(this.opts.attachDir) ? 'edge' : 'chrome') : 'could not connect to the browser');
      else await sleep(300 * attempt, signal);
    }
    this.ws = ws;
    ws.addEventListener('message', (m) => { if (this.ws === ws) this.receive(JSON.parse(String(m.data))); });
    ws.addEventListener('close', () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.close();
    });
    await this.send('Target.setDiscoverTargets', { discover: true }, false);
    // The user's own browser keeps its own download settings.
    if (this.opts.downloadDir && !this.opts.attachDir) {
      fs.mkdirSync(this.opts.downloadDir, { recursive: true });
      await this.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: this.opts.downloadDir, eventsEnabled: true }, false).catch(() => {});
    }
    // The window's own first tab when there is one, so a visible browser does not show an extra blank tab; in a
    // browser the user has open, a tab of the agent's own, never one of theirs.
    const targets = ((await this.send('Target.getTargets', {}, false)).targetInfos ?? []) as { targetId: string; type: string }[];
    const mine = this.shared ? null : targets.find((t) => t.type === 'page')?.targetId;
    const first = mine ?? (await this.send('Target.createTarget', { url: 'about:blank' }, false)).targetId;
    if (!mine) this.created.add(first);
    await this.attach(first);
    this.current = 0;
    // A window for the user, in a browser an earlier Favilla started without the switch in BASE_FLAGS.
    if (this.shared && this.opts.visible && !this.opts.attachDir && (await this.evaluate('navigator.webdriver').catch(() => false)) === true)
      this.profileNote = "Favilla's browser was started by an earlier version of Favilla and tells sites it is automated, so Google's sign-in refuses it there. Ask the user to close all of its windows; it starts without that the next time.";
  }

  private async attach(targetId: string): Promise<Tab> {
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true }, false);
    const tab = { targetId, sessionId };
    this.tabs.push(tab);
    await Promise.all([this.send('Page.enable', {}, sessionId), this.send('Runtime.enable', {}, sessionId), this.send('Network.enable', {}, sessionId), this.send('Log.enable', {}, sessionId).catch(() => {}), this.passAsChrome(sessionId)]);
    return tab;
  }

  private agent: Promise<string | null> | null = null;

  /**
   * Headless Chrome names itself HeadlessChrome in its user agent, and many sites turn that away; the same
   * browser without the word reads them like a person's.
   */
  private async passAsChrome(sessionId: string): Promise<void> {
    if (this.opts.visible) return;
    this.agent ??= this.send('Browser.getVersion', {}, false)
      .then((v: { userAgent?: string }) => (v.userAgent?.includes('HeadlessChrome') ? v.userAgent.replace('HeadlessChrome', 'Chrome') : null))
      .catch(() => null);
    const ua = await this.agent;
    if (ua) await this.send('Emulation.setUserAgentOverride', { userAgent: ua }, sessionId).catch(() => {});
  }

  private async withTemporaryTab<T>(work: (sessionId: string) => Promise<T>, opts: { asChrome?: boolean } = {}): Promise<T> {
    await this.start();
    const { targetId } = await this.send('Target.createTarget', { url: 'about:blank', background: true }, false);
    let sessionId = '';
    try {
      ({ sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true }, false));
      const enabled = this.send('Page.enable', {}, sessionId);
      if (opts.asChrome) await Promise.all([enabled, this.passAsChrome(sessionId)]);
      else await enabled;
      return await work(sessionId);
    } finally {
      this.diagnostics.delete(sessionId);
      await this.send('Target.closeTarget', { targetId }, false).catch(() => {});
    }
  }

  /**
   * A page loaded in a background tab of its own and read once it has settled (the text stops growing), for
   * reading pages that build themselves with JavaScript. The agent's tabs and their state are left alone.
   */
  async render(url: string, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<{ html: string; url: string; title: string }> {
    return this.withTemporaryTab(async (sessionId) => {
      const r = await this.send('Page.navigate', { url }, sessionId);
      if (r?.errorText) throw new Error(`could not open ${url}: ${r.errorText}`);
      const deadline = Date.now() + (opts.timeoutMs ?? 20_000);
      let last = -1;
      let steady = 0;
      while (Date.now() < deadline && !opts.signal?.aborted) {
        await new Promise((res) => setTimeout(res, 400));
        const v = await this.send('Runtime.evaluate', { expression: '[document.readyState, document.body ? document.body.innerText.length : 0]', returnByValue: true }, sessionId).catch(() => null);
        const [state, length] = (v?.result?.value as [string, number] | undefined) ?? ['loading', 0];
        steady = state === 'complete' && length > 0 && length === last ? steady + 1 : 0;
        last = length;
        if (steady >= 2) break;
      }
      if (opts.signal?.aborted) throw new Error('stopped');
      const page = await this.send('Runtime.evaluate', { expression: '({ html: document.documentElement.outerHTML, url: location.href, title: document.title })', returnByValue: true }, sessionId);
      return page.result.value as { html: string; url: string; title: string };
    }, { asChrome: true });
  }

  private receive(msg: any): void {
    if (msg.id !== undefined) {
      const p = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.error) p?.reject(new Error(msg.error.message));
      else p?.resolve(msg.result);
      return;
    }
    const params = msg.params ?? {};
    this.diagnostics.get(msg.sessionId)?.(msg.method, params);
    const mine = !msg.sessionId || msg.sessionId === this.sessionId;
    switch (msg.method) {
      case 'Page.frameNavigated':
        if (!params.frame?.parentId && params.frame?.loaderId) {
          this.committedLoaders.set(msg.sessionId ?? '', params.frame.loaderId);
        }
        break;
      case 'Page.loadEventFired': {
        const sid = msg.sessionId ?? '';
        const curLoader = this.committedLoaders.get(sid);
        if (curLoader) this.loadedLoaders.set(sid, curLoader);
        if (mine) for (const w of this.loadWaiters.splice(0)) w();
        break;
      }
      case 'Page.javascriptDialogOpening':
        // The click that opened it was meant: accept, and say so.
        this.events.push(`${params.type} dialog "${oneLine(params.message ?? '', 120)}" was accepted`);
        void this.send('Page.handleJavaScriptDialog', { accept: true, ...(params.type === 'prompt' ? { promptText: params.defaultPrompt ?? '' } : {}) }, msg.sessionId).catch(() => {});
        break;
      case 'Target.targetCreated': {
        const info = params.targetInfo ?? {};
        // A page this one opened (target=_blank, window.open): follow it, as a person would.
        if (info.type === 'page' && info.openerId && this.tabs.some((t) => t.targetId === info.openerId)) {
          void this.attach(info.targetId)
            .then(() => {
              this.current = this.tabs.length - 1;
              this.events.push(`the page opened a new tab (tab ${this.tabs.length}); now in it`);
            })
            .catch(() => {});
        }
        break;
      }
      case 'Target.targetDestroyed': {
        const i = this.tabs.findIndex((t) => t.targetId === params.targetId);
        if (i >= 0) {
          this.tabs.splice(i, 1);
          if (this.current >= this.tabs.length) this.current = Math.max(0, this.tabs.length - 1);
        }
        break;
      }
      case 'Browser.downloadWillBegin':
        this.downloads.set(params.guid, params.suggestedFilename ?? 'download');
        break;
      case 'Browser.downloadProgress':
        if (params.state === 'completed') this.events.push(`downloaded ${path.join(this.opts.downloadDir ?? '', this.downloads.get(params.guid) ?? 'a file')}`);
        else if (params.state === 'canceled') this.events.push(`a download of ${this.downloads.get(params.guid) ?? 'a file'} was cancelled`);
        break;
      case 'Runtime.consoleAPICalled':
        if (mine && (params.type === 'error' || params.type === 'warning' || params.type === 'assert')) {
          this.note(`console.${params.type}: ${(params.args ?? []).map((a: any) => a.value ?? a.description ?? '').join(' ')}`);
        }
        break;
      case 'Runtime.exceptionThrown':
        if (mine) this.note(`uncaught: ${params.exceptionDetails?.exception?.description ?? params.exceptionDetails?.text ?? 'exception'}`);
        break;
      case 'Log.entryAdded':
        if (mine && params.entry?.text && FILE_ORIGIN_ERROR.test(params.entry.text)) this.note(params.entry.text);
        break;
      case 'Network.responseReceived':
        if (mine && params.response?.status >= 400) this.note(`HTTP ${params.response.status} ${params.response.url}`);
        break;
      case 'Network.loadingFailed':
        if (mine && !params.canceled) this.note(`request failed: ${params.errorText}${params.type ? ` (${params.type})` : ''}${params.corsErrorStatus ? `: CORS policy (${params.corsErrorStatus.corsError})` : ''}`);
        break;
    }
  }

  private warmPaintTabs = new Map<string, { targetId: string; sessionId: string; html: string }>();
  private foregroundDirty = false;

  /**
   * Lay out a page of HTML in a background tab at an exact size and pixel density and take its picture: the
   * drawing tool's canvas. `probe` runs once fonts and images are in and returns what the caller wants measured.
   */
  async paint(
    html: string,
    opts: { width: number; height: number; scale?: number; transparent?: boolean; probe?: string; warmKey?: string; skipShot?: boolean },
  ): Promise<{ png: Buffer; probe: unknown }> {
    if (opts.warmKey) {
      await this.start();
      let warm = this.warmPaintTabs.get(opts.warmKey);
      const runInWarm = async (w: { targetId: string; sessionId: string; html: string }) => {
        try {
          await this.send('Page.bringToFront', {}, w.sessionId);
          if (w.html !== html) {
            await this.send('Emulation.setDeviceMetricsOverride', { width: opts.width, height: opts.height, deviceScaleFactor: opts.scale ?? 1, mobile: false }, w.sessionId);
            const tree = await this.send('Page.getFrameTree', {}, w.sessionId);
            await this.send('Page.setDocumentContent', { frameId: tree.frameTree.frame.id, html }, w.sessionId);
            await this.send(
              'Runtime.evaluate',
              { expression: 'Promise.race([Promise.all([document.fonts.ready, ...[...document.images].map((i) => i.decode().catch(() => {}))]), new Promise((r) => setTimeout(r, 2000))])', awaitPromise: true },
              w.sessionId,
            );
            w.html = html;
          }
          const probe = opts.probe ? (await this.send('Runtime.evaluate', { expression: opts.probe, returnByValue: true, awaitPromise: true }, w.sessionId))?.result?.value : undefined;
          const png = opts.skipShot
            ? Buffer.alloc(0)
            : Buffer.from((await this.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: opts.width, height: opts.height, scale: 1 } }, w.sessionId)).data, 'base64');
          return { png, probe };
        } finally {
          const active = this.tabs[this.current];
          if (active && active.sessionId !== w.sessionId) {
            this.foregroundDirty = true;
            await this.send('Page.bringToFront', {}, active.sessionId).catch(() => {});
          }
        }
      };
      if (warm) {
        try {
          return await runInWarm(warm);
        } catch {
          this.warmPaintTabs.delete(opts.warmKey);
          await this.send('Target.closeTarget', { targetId: warm.targetId }, false).catch(() => {});
          this.created.delete(warm.targetId);
        }
      }
      const { targetId } = await this.send('Target.createTarget', { url: 'about:blank', background: true }, false);
      this.created.add(targetId);
      const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true }, false);
      await this.send('Page.enable', {}, sessionId);
      warm = { targetId, sessionId, html: '' };
      this.warmPaintTabs.set(opts.warmKey, warm);
      return await runInWarm(warm);
    }
    return this.withTemporaryTab(async (sessionId) => {
      // In front for the moment it takes: a tab behind another one gets no frames drawn and its fonts put off,
      // so its capture waits ever longer. Closing it hands the front back.
      await this.send('Page.bringToFront', {}, sessionId);
      await this.send('Emulation.setDeviceMetricsOverride', { width: opts.width, height: opts.height, deviceScaleFactor: opts.scale ?? 1, mobile: false }, sessionId);
      if (opts.transparent) await this.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } }, sessionId);
      const tree = await this.send('Page.getFrameTree', {}, sessionId);
      await this.send('Page.setDocumentContent', { frameId: tree.frameTree.frame.id, html }, sessionId);
      // Fonts and pictures in, for two seconds at most: a background tab may put font loads off indefinitely (the
      // capture then draws with what is there), and it gets no animation frames, so none are waited for.
      await this.send(
        'Runtime.evaluate',
        { expression: 'Promise.race([Promise.all([document.fonts.ready, ...[...document.images].map((i) => i.decode().catch(() => {}))]), new Promise((r) => setTimeout(r, 2000))])', awaitPromise: true },
        sessionId,
      );
      const probe = opts.probe ? (await this.send('Runtime.evaluate', { expression: opts.probe, returnByValue: true, awaitPromise: true }, sessionId))?.result?.value : undefined;
      const shot = opts.skipShot
        ? null
        : await this.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: opts.width, height: opts.height, scale: 1 } }, sessionId);
      return { png: shot ? Buffer.from(shot.data, 'base64') : Buffer.alloc(0), probe };
    });
  }

  private async navigateToReady(url: string, sessionId: string, polls: number): Promise<void> {
    await this.send('Page.navigate', { url }, sessionId);
    for (let i = 0; i < polls; i++) {
      const r = await this.send('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true }, sessionId);
      if (r?.result?.value === 'complete') break;
      await new Promise((res) => setTimeout(res, 100));
    }
  }

  /**
   * A page opened by its address at an exact size, held while `work` runs: it evaluates in the page and captures it,
   * frame after frame (the film tool). In front for the time it takes, so its fonts and pictures are drawn; the tab
   * closes after.
   */
  async withFilmGL<T>(work: (browser: BrowserSession) => Promise<T>): Promise<T> {
    if (this.visible || this.opts.attachDir || this.opts.softwareGL) return work(this);
    if (!this.starting && !this.ws) this.filmGL = true;
    if (!this.filmGL) {
      const dedicated = new BrowserSession(this.executable, this.proxy);
      try { return await (this.signal ? dedicated.withSignal(this.signal, () => dedicated.withFilmGL(work)) : dedicated.withFilmGL(work)); }
      finally { dedicated.close(); }
    }
    this.hardwareGL ??= Boolean(await this.evaluatePage('about:blank', `!!document.createElement('canvas').getContext('webgl2')`));
    if (this.hardwareGL) return work(this);
    const fallback = new BrowserSession(this.executable, this.proxy, { softwareGL: true });
    try { return await (this.signal ? fallback.withSignal(this.signal, () => work(fallback)) : work(fallback)); }
    finally { fallback.close(); }
  }

  async withPage<T>(url: string, size: { width: number; height: number; transparent?: boolean; initScript?: string; warn?: (msg: string) => void }, work: (page: FilmPage) => Promise<T>): Promise<T> {
    return this.withTemporaryTab(async (sessionId) => {
      await this.send('Page.bringToFront', {}, sessionId);
      await this.send('Emulation.setDeviceMetricsOverride', { width: size.width, height: size.height, deviceScaleFactor: 1, mobile: false }, sessionId);
      if (size.transparent) await this.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } }, sessionId);
      if (size.initScript) await this.send('Page.addScriptToEvaluateOnNewDocument', { source: size.initScript }, sessionId);
      if (size.warn) {
        this.diagnostics.set(sessionId, pageDiagnostics(size.warn));
        await Promise.all(['Runtime.enable', 'Network.enable'].map(method => this.send(method, {}, sessionId)));
      }
      await this.navigateToReady(url, sessionId, 300);
      const evaluate = async (expression: string, limitMs = 120_000) => {
        const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId, limitMs);
        if (r?.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? 'the page failed');
        return r?.result?.value;
      };
      const capture = async (format: 'jpeg' | 'png', quality = 92, [x, y, width, height]: FilmCrop = [0, 0, size.width, size.height]) =>
        Buffer.from((await this.send('Page.captureScreenshot', { format, ...(format === 'jpeg' ? { quality } : {}), clip: { x, y, width, height, scale: 1 } }, sessionId)).data, 'base64');
      return await work({ evaluate, capture });
    });
  }

  /**
   * Opens a page by its address in a background tab, and returns what `expression` (a promise) gives once the page has
   * loaded: work a page does with the browser's own engines, like rendering sound offline. The tab closes after.
   */
  async evaluatePage(url: string, expression: string, limitMs = 300_000): Promise<unknown> {
    return this.withTemporaryTab(async (sessionId) => {
      await this.navigateToReady(url, sessionId, 150);
      const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId, limitMs);
      if (r?.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? 'the page failed');
      return r?.result?.value;
    });
  }

  async viewport(width: number, height: number, desktop = false): Promise<void> {
    this.size = { width, height };
    // A visible window keeps its own size unless a size is asked for.
    if (this.opts.visible && !this.emulated && width === 1280 && height === 800 && !desktop) return;
    this.emulated = true;
    const phone = !desktop && width < 600;
    await this.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: phone });
    await this.send('Emulation.setTouchEmulationEnabled', { enabled: phone });
  }

  private waitForLoad(ms = 20_000): { promise: Promise<void>; cancel: () => void } {
    let cancel!: () => void;
    const signal = this.signal;
    const promise = new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        const i = this.loadWaiters.indexOf(done);
        if (i >= 0) this.loadWaiters.splice(i, 1);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.loadWaiters.push(done);
      signal?.addEventListener('abort', done, { once: true });
      cancel = done;
      if (signal?.aborted) done();
    });
    return { promise, cancel };
  }

  private async navigate(method: string, params: Record<string, unknown> = {}, ms = 20_000): Promise<void> {
    const generation = this.generation;
    const deadline = Date.now() + ms;
    const sessionKey = this.sessionId;
    let loaded = this.waitForLoad(ms);
    try {
      const r = await this.send(method, params);
      if (r?.errorText) throw new Error(`could not open ${params.url}: ${r.errorText}`);
      const expectedLoader = typeof r?.loaderId === 'string' ? r.loaderId : '';
      while (true) {
        if (expectedLoader && this.loadedLoaders.get(sessionKey) === expectedLoader) break;
        await loaded.promise;
        this.signal?.throwIfAborted();
        if (!this.ws || generation !== this.generation) throw new Error('the browser closed');
        const remaining = deadline - Date.now();
        if (remaining <= 0 || !expectedLoader || !this.committedLoaders.size || this.loadedLoaders.get(sessionKey) === expectedLoader) break;
        loaded.cancel();
        loaded = this.waitForLoad(Math.min(remaining, 5_000));
      }
    } finally {
      loaded.cancel();
    }
  }

  /**
   * Until the page in the current tab has loaded. Polled rather than waited for as an event: a tab that was just
   * opened may have loaded before it was attached, and a navigation a click started needs a moment to begin.
   */
  private async loaded(ms = 15_000): Promise<void> {
    await sleep(300, this.signal);
    const until = Date.now() + ms;
    while (Date.now() < until) {
      try {
        if ((await this.evaluate<string>('document.readyState')) === 'complete') return;
      } catch {
        this.signal?.throwIfAborted();
        // The old page went away mid-check: the new one is on its way.
      }
      await sleep(100, this.signal);
    }
  }

  async ensureActiveVisible(): Promise<void> {
    if (!this.foregroundDirty || !this.tabs.length) return;
    this.foregroundDirty = false;
    const sessionId = this.sessionId;
    await this.send('Page.bringToFront', {}, sessionId).catch(() => {});
    await this.send('Emulation.setFocusEmulationEnabled', { enabled: true }, sessionId).catch(() => {});
  }

  async open(url: string): Promise<void> {
    if (this.foregroundDirty && this.tabs.length) await this.ensureActiveVisible();
    await this.navigate('Page.navigate', { url });
  }

  /**
   * `script`: what the model wrote for a js action. It runs as the DevTools console runs a line, so `await` at the
   * top is allowed and a `const` may be declared again by a later action: without it a script that awaits stopped the
   * whole action list with "await is only valid in async functions" (2026-11-17). When a model working in a TypeScript
   * repo slips a type assertion or non-null `!` into a `js` action, strip types with esbuild on SyntaxError and retry once.
   */
  async evaluate<T = unknown>(expression: string, script = false): Promise<T> {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, ...(script ? { replMode: true } : {}) });
    if (r.exceptionDetails) {
      const msg = r.exceptionDetails.exception?.description ?? r.exceptionDetails.text;
      if (script && /^SyntaxError\b/.test(msg)) {
        const stripped = await stripTsForEval(expression);
        if (stripped) {
          const retry = await this.send('Runtime.evaluate', { expression: stripped, returnByValue: true, awaitPromise: true, replMode: true });
          if (!retry.exceptionDetails) return retry.result?.value as T;
          const retryMsg = retry.exceptionDetails.exception?.description ?? retry.exceptionDetails.text;
          if (!/^SyntaxError\b/.test(retryMsg)) throw new Error(retryMsg);
        }
      }
      throw new Error(msg);
    }
    return r.result?.value as T;
  }

  /** The page's interactive elements with refs, in-view ones first. */
  async snapshot(): Promise<{ lines: string[]; more: number }> {
    return (await this.evaluate<{ lines: string[]; more: number }>(SNAPSHOT)) ?? { lines: [], more: 0 };
  }

  /** Per-URL inspection cache so consecutive calls on the same page omit unchanged layout blocks and unchanged refs. */
  inspectionFor(url: string): { facts: Map<string, string[]>; snapshot?: ElementSnapshotCache } {
    if (!this.lastInspection || this.lastInspection.url !== url) {
      this.lastInspection = { url, facts: new Map() };
    }
    return this.lastInspection;
  }

  resetInspection(): void {
    this.lastInspection = null;
  }

  formatElements(elements: { lines: string[]; more: number }, url: string, dedupe: boolean): string {
    if (!elements.lines.length) {
      if (!dedupe) this.resetInspection();
      return '';
    }
    if (!dedupe || !url) {
      this.resetInspection();
      return formatElementSnapshot(elements, undefined, () => {}, false);
    }
    const state = this.inspectionFor(url);
    return formatElementSnapshot(elements, state.snapshot, (next) => { state.snapshot = next; }, true);
  }

  async readText(max: number): Promise<string> {
    const t = (await this.evaluate<string>(READ)) ?? '';
    return t.length > max ? `${t.slice(0, max)}\n… (${t.length - max} more characters)` : t;
  }

  async tabList(): Promise<string[]> {
    const infos = ((await this.send('Target.getTargets', {}, false)).targetInfos ?? []) as { targetId: string; title: string; url: string }[];
    return this.tabs.map((t, i) => {
      const info = infos.find((x) => x.targetId === t.targetId);
      return `${i + 1}${i === this.current ? '*' : ''} ${oneLine(info?.title || '(untitled)', 60)} — ${oneLine(info?.url ?? '', 100)}`;
    });
  }

  /** The point to press on an element, scrolled into view, and what covers it there if something does. */
  private async point(q: Target | Point): Promise<{ x: number; y: number; covered: string | null }> {
    if (Array.isArray(q)) {
      const [x, y] = q, k = this.shotScale;
      if (q.length !== 2 || !q.every(Number.isFinite) || x < 0 || y < 0 || x > this.size.width * k - 1 || y > this.size.height * k - 1)
        throw new Error('click needs [x, y] inside the main screenshot.');
      return { x: x / k, y: y / k, covered: null };
    }
    const box = await this.evaluate<{ x: number; y: number; covered: string | null } | null>(
      `(() => { const e = (${FIND})(${JSON.stringify(q)}); if (!e) return null; e.scrollIntoView({ block: 'center', inline: 'center' }); const r = e.getBoundingClientRect(); const x = r.left + r.width / 2, y = r.top + r.height / 2; const top = document.elementFromPoint(x, y); const covered = top && top !== e && !e.contains(top) && !top.contains(e) ? top.tagName.toLowerCase() + (top.id ? '#' + top.id : top.className && typeof top.className === 'string' ? '.' + top.className.trim().split(/\\s+/)[0] : '') : null; return { x, y, covered }; })()`,
    );
    if (!box) throw new Error(missing(q));
    return box;
  }

  /** Let go of a button that {click, hold: true} kept pressed. */
  async release(): Promise<void> {
    const h = this.held;
    if (!h) return;
    this.held = null;
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: h.x, y: h.y, button: h.button, clickCount: 1 }).catch(() => {});
  }

  private async mouse(x: number, y: number, button: 'left' | 'right', clicks: number): Promise<void> {
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' });
    for (let c = 1; c <= clicks; c++) {
      await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount: c });
      await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount: c });
    }
  }

  private async stroke(a: StrokeAction): Promise<string> {
    const scale = this.shotScale;
    const path = planStroke(a, this.size.width * scale, this.size.height * scale);
    const tab = this.sessionId;
    const mouse = 'Input.dispatchMouseEvent';
    let x = path[0][0] / scale, y = path[0][1] / scale;
    await this.send(mouse, { type: 'mouseMoved', x, y, button: 'none', buttons: 0 }, tab);
    try {
      await this.send(mouse, { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 }, tab);
      const start = performance.now();
      let last = start;
      for (const [sx, sy, t] of path.slice(1)) {
        // Real intervals also serve brushes that time delivery themselves. Wait for each ACK so a busy
        // page never gets a queue of moves, or a burst of overdue samples when it becomes responsive.
        const delay = Math.max(start + t, last + 8) - performance.now();
        if (delay > 0) await sleep(delay, this.signal);
        x = sx / scale;
        y = sy / scale;
        last = performance.now();
        await this.send(mouse, { type: 'mouseMoved', x, y, button: 'left', buttons: 1 }, tab);
      }
    } finally {
      // Even a down whose ACK was cancelled may have reached the page. Release on that same tab.
      await this.send(mouse, { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 }, tab, 2000, null);
    }
    return 'drew a stroke';
  }

  private async key(combo: string): Promise<void> {
    // "+" and "ctrl++" press the plus key itself; everything else splits on "+".
    const plus = combo === '+' || combo.endsWith('++');
    const parts = (plus ? combo.slice(0, -1) : combo).split('+').map((p) => p.trim()).filter(Boolean);
    const name = plus ? '+' : (parts.pop() ?? '');
    if (!name) throw new Error(`"${combo}" names no key`);
    const modifiers = parts.reduce((m, p) => m | (MODIFIERS[p.toLowerCase()] ?? 0), 0);
    const k = KEYS[name.toLowerCase()] ?? { code: /^[a-z]$/i.test(name) ? `Key${name.toUpperCase()}` : /^\d$/.test(name) ? `Digit${name}` : name, key: name, keyCode: name.toUpperCase().charCodeAt(0), text: name.length === 1 ? name : undefined };
    const text = modifiers & ~8 ? undefined : k.text;
    await this.send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key: k.key, code: k.code, windowsVirtualKeyCode: k.keyCode, text, modifiers });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k.key, code: k.code, windowsVirtualKeyCode: k.keyCode, modifiers });
  }

  /** Runs one action; throws with what went wrong so the caller can stop and show the page as it is. */
  async act(a: BrowserAction, cwd = process.cwd()): Promise<string> {
    this.signal?.throwIfAborted();
    await this.release();
    if ('click' in a) {
      const p = await this.point(a.click);
      if (a.hold) {
        // Pressed and not let go, so the screenshot shows the pressed state (:active): a page's own script cannot
        // fake it, and a model checking a pressed button had written Chrome scripts of its own to see it (2026-11-05).
        const button = a.button ?? 'left';
        await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y, button: 'none' });
        await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button, clickCount: 1 });
        this.held = { x: p.x, y: p.y, button };
        return `pressed ${a.click} and held it down (the next action or call lets go)${p.covered ? ` (a ${p.covered} was over it, so the press went there)` : ''}`;
      }
      await this.mouse(p.x, p.y, a.button ?? 'left', a.double ? 2 : 1);
      return `${a.double ? 'double-' : ''}${a.button === 'right' ? 'right-' : ''}clicked ${a.click}${p.covered ? ` (a ${p.covered} was over it, so the click went there)` : ''}`;
    }
    if ('hover' in a) {
      const p = await this.point(a.hover);
      await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y, button: 'none' });
      return `hovered over ${a.hover}`;
    }
    if ('stroke' in a) return this.stroke(a);
    if ('type' in a) {
      if (a.into) {
        const found = await this.evaluate<boolean>(`(() => { const e = (${FIND})(${JSON.stringify(a.into)}); if (!e) return false; e.scrollIntoView({ block: 'center' }); e.focus(); if ('select' in e) e.select(); return true; })()`);
        if (!found) throw new Error(missing(a.into));
      }
      await this.send('Input.insertText', { text: a.type });
      return `typed ${JSON.stringify(oneLine(a.type, 40))}${a.into ? ` into ${a.into}` : ''}`;
    }
    if ('fill' in a) {
      // Focus, select what is there, and type over it: the page sees the same input events as from a person.
      const found = await this.evaluate<boolean>(
        `(() => { const e = (${FIND})(${JSON.stringify(a.fill)}); if (!e) return false; e.scrollIntoView({ block: 'center' }); e.focus(); if ('select' in e && typeof e.select === 'function') e.select(); else { const r = document.createRange(); r.selectNodeContents(e); const s = getSelection(); s.removeAllRanges(); s.addRange(r); } return true; })()`,
      );
      if (!found) throw new Error(missing(a.fill));
      if (a.value) await this.send('Input.insertText', { text: a.value });
      else await this.key('Delete');
      return `filled ${a.fill} with ${JSON.stringify(oneLine(a.value, 40))}`;
    }
    if ('select' in a) {
      const r = await this.evaluate<string>(
        `(() => { const e = (${FIND})(${JSON.stringify(a.select)}); if (!e) return 'missing'; if (e.tagName !== 'SELECT') return 'not a select'; const want = ${JSON.stringify(a.option)}.trim().toLowerCase(); const opts = [...e.options]; const o = opts.find((x) => x.text.trim().toLowerCase() === want || x.value.toLowerCase() === want) || opts.find((x) => x.text.trim().toLowerCase().includes(want)); if (!o) return 'options: ' + opts.map((x) => x.text.trim()).join(', '); e.value = o.value; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); return 'ok:' + o.text.trim(); })()`,
      );
      if (r === 'missing') throw new Error(missing(a.select));
      if (r === 'not a select') throw new Error(`${a.select} is not a <select>; open it with click and click the option instead`);
      if (!r.startsWith('ok:')) throw new Error(`${a.select} has no option "${a.option}"; ${r}`);
      return `chose "${r.slice(3)}" in ${a.select}`;
    }
    if ('check' in a || 'uncheck' in a) {
      const q = 'check' in a ? a.check : a.uncheck;
      const want = 'check' in a;
      const state = await this.evaluate<boolean | null>(`(() => { const e = (${FIND})(${JSON.stringify(q)}); if (!e) return null; return 'checked' in e ? e.checked : e.getAttribute('aria-checked') === 'true'; })()`);
      if (state === null) throw new Error(missing(q));
      if (state !== want) {
        const p = await this.point(q);
        await this.mouse(p.x, p.y, 'left', 1);
      }
      return `${want ? 'checked' : 'unchecked'} ${q}${state === want ? ' (it already was)' : ''}`;
    }
    if ('upload' in a) {
      const r = await this.send('Runtime.evaluate', { expression: `(${FIND})(${JSON.stringify(a.upload)})` });
      if (!r.result?.objectId) throw new Error(missing(a.upload));
      const files = a.files.map((f) => resolvePath(cwd, f));
      for (const f of files) if (!fs.existsSync(f)) throw new Error(`no such file to upload: ${f}`);
      await this.send('DOM.setFileInputFiles', { files, objectId: r.result.objectId });
      return `attached ${files.map((f) => path.basename(f)).join(', ')} to ${a.upload}`;
    }
    if ('press' in a) {
      for (const combo of a.press.trim().split(/\s+/)) await this.key(combo);
      return `pressed ${a.press}`;
    }
    if ('wait' in a) {
      if (typeof a.wait === 'number') {
        await sleep(Math.min(a.wait, 15_000), this.signal);
        return `waited ${a.wait} ms`;
      }
      const key = a.wait.trim().toLowerCase();
      if (key === 'load') {
        await this.loaded();
        return 'the page loaded';
      }
      if (key === 'domcontentloaded') {
        const until = Date.now() + 15_000;
        while (Date.now() < until) {
          try {
            const rs = await this.evaluate<string>('document.readyState');
            if (rs === 'interactive' || rs === 'complete') return 'the DOM loaded';
          } catch {
            this.signal?.throwIfAborted();
          }
          await sleep(100, this.signal);
        }
        return 'the DOM loaded';
      }
      if (key === 'networkidle' || key === 'networkidle0' || key === 'networkidle2' || key === 'idle') {
        // Real-time apps hold open SSE/WebSocket streams forever; settle on document load + bounded font/paint quiet window.
        await this.loaded();
        await this.evaluate('Promise.race([document.fonts ? document.fonts.ready : Promise.resolve(), new Promise((r) => setTimeout(r, 1200))])').catch(() => {});
        await sleep(250, this.signal);
        return 'the page settled';
      }
      for (let t = 0; t < 100; t++) {
        if (await this.evaluate<boolean>(`!!(${FIND})(${JSON.stringify(a.wait)})`)) return `${a.wait} appeared`;
        await sleep(100, this.signal);
      }
      throw new Error(`${a.wait} did not appear within 10 s`);
    }
    if ('scroll' in a) {
      if (typeof a.scroll === 'number') await this.evaluate(`window.scrollBy(0, ${Number(a.scroll)})`);
      else if (!(await this.evaluate<boolean>(`(() => { const e = (${FIND})(${JSON.stringify(a.scroll)}); if (e) e.scrollIntoView({ block: 'start' }); return !!e; })()`))) throw new Error(missing(a.scroll));
      return `scrolled ${a.scroll}`;
    }
    if ('back' in a || 'forward' in a) {
      const h = await this.send('Page.getNavigationHistory');
      const to = h.entries[h.currentIndex + ('back' in a ? -1 : 1)];
      if (!to) throw new Error(`there is no page to go ${'back' in a ? 'back' : 'forward'} to`);
      await this.navigate('Page.navigateToHistoryEntry', { entryId: to.id }, 15_000);
      return `went ${'back' in a ? 'back' : 'forward'} to ${oneLine(to.url, 80)}`;
    }
    if ('reload' in a) {
      await this.navigate('Page.reload', {}, 15_000);
      return 'reloaded the page';
    }
    if ('tab' in a) {
      if (a.tab === 'list') return `tabs: ${(await this.tabList()).join('; ')}`;
      if (a.tab === 'new') {
        const { targetId } = await this.send('Target.createTarget', { url: 'about:blank' }, false);
        this.created.add(targetId);
        await this.attach(targetId);
        this.current = this.tabs.length - 1;
        if (a.url) await this.open(a.url);
        return `opened a new tab${a.url ? ` with ${a.url}` : ''}`;
      }
      if (a.tab === 'close') {
        const t = this.tabs[this.current];
        if (!t || this.tabs.length < 2) throw new Error('this is the only tab');
        await this.send('Target.closeTarget', { targetId: t.targetId }, false);
        this.tabs.splice(this.current, 1);
        this.current = Math.max(0, this.current - 1);
        return `closed the tab; now in tab ${this.current + 1}`;
      }
      const i = Number(a.tab) - 1;
      if (!this.tabs[i]) throw new Error(`there is no tab ${a.tab}; ${(await this.tabList()).join('; ')}`);
      this.current = i;
      await this.send('Target.activateTarget', { targetId: this.tabs[i].targetId }, false).catch(() => {});
      return `switched to tab ${a.tab}`;
    }
    if ('js' in a) {
      const v = await this.evaluate<unknown>(a.js, true);
      return `ran the script: ${oneLine(JSON.stringify(v) ?? 'undefined', 400)}`;
    }
    if ('read' in a) return 'read the page text (below)';
    if ('measure' in a) {
      const m = await this.evaluate<DesignMeasure>(MEASURE_SCRIPT);
      if (!m) throw new Error('the page could not be measured');
      return `measured the page against the bar of well-made brand sites:\n${designReport(m)}`;
    }
    if ('zoom' in a) {
      // A part of what the screenshot shows, captured again at two or three times the pixels: small text, edges.
      // The numbers are read off that screenshot, which may hold more pixels than the page has.
      const [x, y, w, h] = a.zoom.map((n) => Number(n) / this.shotScale);
      if (!(w >= 4 && h >= 4)) throw new Error('zoom is [x, y, width, height] in the screenshot\'s pixels');
      const [sx, sy] = (await this.evaluate<[number, number]>('[scrollX, scrollY]')) ?? [0, 0];
      const scale = Math.max(1, Math.min(3, 1200 / Math.max(w, h)));
      const shot = await this.send('Page.captureScreenshot', { format: 'png', clip: { x: x + sx, y: y + sy, width: w, height: h, scale } });
      this.zooms.push({ type: 'image', mediaType: 'image/png', data: shot.data, name: `zoom [${[x, y, w, h].join(', ')}]` });
      return `zoomed into [${[x, y, w, h].join(', ')}] at ${+scale.toFixed(2)}× (picture ${this.zooms.length + 1})`;
    }
    throw new Error(`unknown action ${JSON.stringify(a)}`);
  }

  /** The viewport as it stands, `scale` picture pixels to one page pixel. */
  async capture(width: number, height: number, scale = 1): Promise<Buffer> {
    this.shotScale = scale;
    let options: Record<string, unknown> = {};
    if (scale !== 1) {
      const [x, y] = (await this.evaluate<[number, number]>('[scrollX, scrollY]')) ?? [0, 0];
      options = { clip: { x, y, width, height, scale } };
    }
    const shot = await this.send('Page.captureScreenshot', { format: 'png', ...options });
    return Buffer.from(shot.data, 'base64');
  }

  private lastShots = new Map<string, Buffer>();

  rememberShot(key: string, buf: Buffer): Buffer | undefined {
    const prev = this.lastShots.get(key);
    this.lastShots.delete(key);
    this.lastShots.set(key, buf);
    if (this.lastShots.size > 6) {
      const oldest = this.lastShots.keys().next().value;
      if (oldest !== undefined) this.lastShots.delete(oldest);
    }
    return prev;
  }

  async captureRegion(x: number, y: number, width: number, height: number, scale = SHOT_SCALE): Promise<Buffer> {
    const [sx, sy] = (await this.evaluate<[number, number]>('[scrollX, scrollY]')) ?? [0, 0];
    const shot = await this.send('Page.captureScreenshot', { format: 'png', clip: { x: x + sx, y: y + sy, width, height, scale } });
    return Buffer.from(shot.data, 'base64');
  }

  /** An exact 1× width×height PNG of the current viewport, after fonts and images settle. */
  async exportPng(width: number, height: number): Promise<Buffer> {
    await this.evaluate('Promise.race([Promise.all([document.fonts.ready, ...[...document.images].map((i) => i.decode().catch(() => {}))]), new Promise((r) => setTimeout(r, 2000))])').catch(() => {});
    const [x, y] = (await this.evaluate<[number, number]>('[scrollX, scrollY]')) ?? [0, 0];
    const shot = await this.send('Page.captureScreenshot', { format: 'png', clip: { x, y, width, height, scale: 1 } });
    return Buffer.from(shot.data, 'base64');
  }

  /** The whole page as one strip, 6000 px at most: for a sheet a person reads. A model gets `screens`. */
  async strip(width: number, height: number): Promise<Buffer> {
    this.shotScale = 1;
    const metrics = await this.send('Page.getLayoutMetrics');
    const h = Math.min(6000, Math.ceil(metrics.cssContentSize?.height ?? metrics.contentSize?.height ?? height));
    const shot = await this.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width, height: Math.max(height, h), scale: 1 }, captureBeyondViewport: true });
    return Buffer.from(shot.data, 'base64');
  }

  /**
   * The whole page as the screens a visitor scrolls through, top to bottom, the last one ending at the page's end.
   * It was one strip taken beyond the viewport: a long page reached the model shrunk to a ribbon, pinned parts stayed
   * where they were at the top, and what a page shows on scroll never showed. Models did not use it and walked a
   * page a screen a call instead: of some 27 requests for one landing page, 20 were looks (five pages at two widths,
   * 2026-11-11). Each screen here is the real viewport after scrolling to it, and the page ends where it began.
   */
  async screens(width: number, height: number, scale = 1): Promise<{ shots: Buffer[]; pageHeight: number; total: number; step: number }> {
    const [top, full, w, h] = (await this.evaluate<number[]>('[scrollY, Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0), innerWidth, innerHeight]')) ?? [0, height, width, height];
    // The screen as the page lays it out: a page with no viewport tag is 980 px wide on a phone, whatever size was asked for.
    width = w || width;
    height = h || height;
    const pageHeight = Math.max(height, Math.ceil(full));
    // A few pixels past a screen's end are not another screen.
    const total = Math.max(1, Math.ceil((pageHeight - 8) / height));
    const shots: Buffer[] = [];
    try {
      for (let i = 0; i < Math.min(total, MAX_SCREENS); i++) {
        // 'instant': a page that sets smooth scrolling would still be on its way when the picture is taken.
        await this.evaluate(`window.scrollTo({ top: ${Math.min(i * height, pageHeight - height)}, behavior: 'instant' })`);
        // What enters on scroll gets the time an entrance is allowed.
        await sleep(i === 0 ? 100 : SCREEN_SETTLE_MS, this.signal);
        shots.push(await this.capture(width, height, scale));
      }
    } finally {
      await this.evaluate(`window.scrollTo({ top: ${top}, behavior: 'instant' })`).catch(() => {});
    }
    return { shots, pageHeight, total, step: height };
  }

  close(): void {
    this.generation++;
    // In a browser the user has open, only the agent's own tabs go.
    if (this.shared && this.ws) for (const targetId of this.created) {
      try {
        this.ws.send(JSON.stringify({ id: ++this.next, method: 'Target.closeTarget', params: { targetId } }));
      } catch { /* the connection is already gone */ }
    }
    for (const p of this.pending.values()) p.reject(new Error('the browser closed'));
    this.pending.clear();
    for (const done of this.loadWaiters.splice(0)) done();
    this.hardwareGL = undefined;
    this.filmGL = false;
    this.committedLoaders.clear();
    this.loadedLoaders.clear();
    this.created.clear();
    this.warmPaintTabs.clear();
    this.shared = false;
    this.held = null;
    const child = this.child;
    // Only an instance we spawned belongs to us. Ask it to release the profile and its helpers together.
    const graceful = child && this.ws?.readyState === WebSocket.OPEN;
    try {
      if (graceful) this.ws!.send(JSON.stringify({ id: ++this.next, method: 'Browser.close' }));
      this.ws?.close();
    } catch {
      /* already closed */
    }
    this.ws = null;
    this.child = null;
    this.starting = null;
    this.tabs = [];
    this.current = 0;
    this.emulated = false;
    this.lastInspection = null;
    const dir = this.dir;
    this.dir = null;
    if (dir) drainBeforeExit((async () => {
      if (child?.pid && child.exitCode === null && child.signalCode === null) {
        if (graceful) await new Promise<void>(resolve => {
          const done = () => { clearTimeout(timer); child.off('exit', done); resolve(); };
          const timer = setTimeout(done, 300);
          child.once('exit', done);
        });
        await killChild(child);
      }
      await removeProfile(dir);
    })());
  }
}

function missing(q: Target): string {
  return /^e\d+$/.test(q) ? `nothing matches ${q} (refs come from the latest element list; the page may have changed since)` : `nothing matches ${q}`;
}

/**
 * Uses web pages the way a person would and shows the result: open a URL or a local file, then click, type,
 * fill forms, choose options, go back, work in tabs, and get the page's interactive elements with refs to act
 * on, a screenshot, what the page logged, dialogs and downloads, and the start of its text (or all of it with
 * read). The browser stays open between calls.
 */
export const browserTool: ToolDef<BrowserInput> = {
  kind: 'web',
  readOnly: false,
  title: (i) => `Browser${i.url ? ` ${i.url}` : ''}${i.actions?.length ? ` (${i.actions.length} action${i.actions.length === 1 ? '' : 's'})` : ''}`,
  async execute(input, ctx) {
    const refusal = ctx.config?.confine && confinedBrowserInputs(ctx.cwd, input);
    if (refusal) return { content: refusal, isError: true };
    const b = ctx.browser?.();
    if (!b) return { content: 'No Chrome, Edge or Chromium was found on this machine; set browserPath in the config.', isError: true };
    const silentShot =
      input.observe === false &&
      Boolean(input.out || input.checkWidths) &&
      !input.scale &&
      !input.show &&
      !(input.actions ?? []).some((a) => 'zoom' in a);
    const receipt = input.observe === false && !silentShot;
    if (receipt && ((!b.running && !input.url) || input.out || input.scale || input.fullPage || input.checkWidths || input.show
      || !input.actions?.length || input.actions.some(a => 'zoom' in a)))
      return { content: 'observe:false needs an open page (or url) with non-zoom actions and no screenshot options. No actions were sent.', isError: true };
    const outAbs = input.out ? resolvePath(ctx.cwd, input.out) : undefined;
    if (outAbs) {
      if (ctx.config?.confine && ![ctx.cwd, scratchDir(ctx.cwd)].some((r) => isInside(r, outAbs))) {
        return { content: `Refused in confined mode: "${input.out}" is outside the workspace.`, isError: true };
      }
      const why = ctx.mayChange?.(outAbs);
      if (why) return { content: why, isError: true };
    }
    return b.withSignal(ctx.signal, async () => {
      // The size stays until another is asked for: a click on a phone layout must not bring the desktop one back.
      const wasOpen = b.running;
      const prevW = b.size.width;
      const prevH = b.size.height;
      const minSide = outAbs ? 32 : 320;
      const maxW = outAbs ? 4096 : 2560;
      const maxH = outAbs ? 4096 : 4000;
      const dualCheck = !!input.checkWidths && !outAbs && !input.fullPage;
      const width = dualCheck ? 1280 : Math.min(Math.max(input.width ?? b.size.width, minSide), maxW);
      const height = dualCheck ? 800 : Math.min(Math.max(input.height ?? (input.width === undefined ? b.size.height : !outAbs && input.width < 600 ? 844 : 800), minSide), maxH);
      const done: string[] = [];
      const receiptOutputs: string[] = [];
      let actionCount = 0;
      let failure = '';
      let reading = false;
      try {
        // Headless and confined callers must not turn a tool request into a desktop window.
        if (ctx.config?.confine || !ctx.interactive) {
          b.setVisible(false);
          if (input.show) done.push('ignored show: the browser stays headless in confined or non-interactive sessions');
        } else if (input.show && b.setVisible(true)) done.push('opened the browser as a window');
        await b.start();
        await b.ensureActiveVisible();
        await b.release();
        await b.viewport(width, height, !!outAbs);
        if (input.url) {
          const target = navigationUrl(ctx.cwd, input.url);
          await b.open(target);
          done.push(`opened ${input.url}`);
        }
        let needsRefs = !!input.url;
        for (const raw of input.actions ?? []) {
          ctx.signal.throwIfAborted();
          const { action: a, target } = actionTarget(raw);
          if (needsRefs && target && /^e\d+$/.test(target)) {
            await b.snapshot();
            needsRefs = false;
          }
          if ('read' in a) reading = true;
          const stepOut = await b.act(a, ctx.cwd);
          done.push(stepOut);
          actionCount++;
          if ('js' in a || 'measure' in a || 'tab' in a) receiptOutputs.push(stepOut);
          if ('reload' in a || 'back' in a || 'forward' in a || 'tab' in a && a.tab !== 'list') needsRefs = true;
          if (!('stroke' in a)) await sleep(150, ctx.signal);
        }
      } catch (e) {
        ctx.signal.throwIfAborted();
        failure = (e as Error).message;
        if (input.url && /^nothing matches e\d+ \(/.test(failure)) {
          failure += '. Opening url in this call loaded a fresh page and reset prior eN refs. Omit url to act on the already-open page, or use a text= or CSS selector when combining url and actions.';
        }
      }
      if (receipt && !failure) {
        const pageText = reading ? [`Text:\n${await b.readText(Math.max(4000, ctx.outputChars - 6000))}`] : [];
        const log = b.takeLog();
        const notes = [...b.takeEvents(), ...log];
        if (log.length) notes.push(...fileOriginNotes(await b.evaluate<string>('location.href'), log));
        return { content: [`Acknowledged ${actionCount} actions. No new screenshot. Observe before judging the result.`, ...receiptOutputs, ...pageText, ...notes].join('\n') };
      }
      // Let the page settle after the last action before looking at it.
      await sleep(500, ctx.signal);
      let image: ImagePart | undefined;
      let screens: ImagePart[] = [];
      let shown = '';
      let page = { title: '', url: '', text: '' };
      let facts = '';
      let elements: { lines: string[]; more: number } = { lines: [], more: 0 };
      let tabs: string[] = [];
      let textLayout = '';
      const wantImages = ctx.model.vision && !silentShot;
      try {
        if (outAbs && !failure) {
          const exported = await b.exportPng(width, height);
          ctx.checkpoints.capture(ctx.turn, outAbs);
          fs.mkdirSync(path.dirname(outAbs), { recursive: true });
          fs.writeFileSync(outAbs, exported);
          ctx.files.recordWrite(outAbs);
          done.push(`saved ${displayPath(ctx.cwd, outAbs)} (${width}×${height})`);
          if (!ctx.model.vision) {
            textLayout =
              (await b
                .evaluate<string>(
                  `(() => {
                    const W = ${width}, H = ${height};
                    const pageH = Math.max(H, document.documentElement.scrollHeight || H);
                    const boxes = [];
                    for (const e of document.querySelectorAll('body *')) {
                      if (e.closest('script,style,noscript')) continue;
                      const own = [...e.childNodes].filter((n) => n.nodeType === 3 && n.textContent.trim()).map((n) => n.textContent.trim()).join(' ');
                      if (!own) continue;
                      const s = getComputedStyle(e);
                      if (s.display === 'none' || s.visibility === 'hidden' || +s.opacity < 0.05) continue;
                      const r = e.getBoundingClientRect();
                      if (r.width < 1 || r.height < 1) continue;
                      boxes.push({ el: e, t: own.replace(/\\s+/g, ' ').slice(0, 24), x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height), r: Math.round(r.right), b: Math.round(r.bottom) });
                    }
                    if (!boxes.length) return '';
                    const clipped = boxes.filter((b) => b.x < -2 || b.y < -2 || b.r > W + 2 || b.b > pageH + 2).map((b) => '"' + b.t + '"');
                    let overlaps = 0;
                    for (let i = 0; i < boxes.length; i++)
                      for (let j = i + 1; j < boxes.length; j++) {
                        const a = boxes[i], c = boxes[j];
                        if (a.el.contains(c.el) || c.el.contains(a.el)) continue;
                        if (Math.min(a.r, c.r) - Math.max(a.x, c.x) > 4 && Math.min(a.b, c.b) - Math.max(a.y, c.y) > 4) overlaps++;
                      }
                    const shown = boxes.slice(0, 8).map((b) => '"' + b.t + '"@' + b.x + ',' + b.y + ' ' + b.w + '×' + b.h).join('; ');
                    return 'Text layout: ' + boxes.length + ' text box' + (boxes.length === 1 ? '' : 'es') + (clipped.length ? ', CLIPPED ' + clipped.join(', ') : ', all inside ' + W + '×' + pageH) + (overlaps ? ', ' + overlaps + ' overlap(s)' : ', no overlap') + ' (' + shown + (boxes.length > 8 ? '; …' : '') + ').';
                  })()`,
                )
                .catch(() => '')) ?? '';
          }
        }
        page = await b.evaluate<typeof page>(`({ title: document.title, url: location.href, text: '' })`);
        if (failure) b.resetInspection();
        if (reading) page.text = await b.readText(Math.max(4000, ctx.outputChars - 6000));
        else facts = await pageFacts(b, width < 600, !failure && page.url ? { previous: b.inspectionFor(page.url).facts } : undefined).catch(() => '');
        if (!dualCheck) elements = await b.snapshot();
        tabs = await b.tabList();
        const shotScale = input.scale === 2 ? 2 : input.scale === 1 ? 1 : SHOT_SCALE;
        const at = shotScale !== 1 ? ` at ${shotScale}×` : '';
        const pureInspect =
          wasOpen &&
          !failure &&
          !outAbs &&
          !input.diffOnly &&
          !input.url &&
          !input.scale &&
          width === prevW &&
          height === prevH &&
          !!input.actions?.length &&
          input.actions.some((a) => 'js' in a || 'measure' in a) &&
          input.actions.every((a) => 'js' in a || 'measure' in a || 'wait' in a);
        if (dualCheck) {
          const dm = await b.evaluate<DesignMeasure>(MEASURE_SCRIPT).catch(() => null);
          const barIssues = dm ? designReport(dm).split('\n').filter((l) => l.startsWith('- OUTSIDE THE BAR')) : [];
          const fin = await b.evaluate<{ seams?: string[] }>(FINISH_SCRIPT).catch(() => null);
          if (fin?.seams?.length) {
            barIssues.push(`- OUTSIDE THE BAR — picture box seam clashing with page ground (harmonize with paint s.gradeForUi or edgeFade): ${fin.seams.join(', ')}.`);
          }
          if (wantImages) {
            image = { type: 'image', mediaType: 'image/png', data: (await b.capture(1280, 800, shotScale)).toString('base64'), name: 'desktop 1280×800', detail: 'high' as const };
          }
          await b.viewport(390, 844, false);
          await sleep(250, ctx.signal);
          const phoneFacts = await pageFacts(b, true).catch(() => '');
          const phoneMeasured = phoneFacts.split('\n').find((l) => l.startsWith('Measured:'));
          if (wantImages) {
            screens = [{ type: 'image', mediaType: 'image/png', data: (await b.capture(390, 844, shotScale)).toString('base64'), name: 'mobile 390×844', detail: 'high' as const }];
          }
          await b.viewport(1280, 800, false);
          // A responsive page can remount its controls on both resize events.
          await sleep(150, ctx.signal);
          elements = await b.snapshot();
          const extras = [
            barIssues.length ? `Design bar (1280×800):\n${barIssues.join('\n')}` : 'Design bar (1280×800): all bars met.',
            phoneMeasured ? `Phone check (390×844) — ${phoneMeasured}` : 'Phone check (390×844): no overflow, clipping, contrast or tap-target (<32px) issues.',
          ];
          facts = [facts, ...extras].filter(Boolean).join('\n');
          shown = wantImages ? `checked at 1280×800 and 390×844, 2 screenshots attached${at}` : 'checked at 1280×800 and 390×844';
        } else if (wantImages && input.fullPage) {
          const whole = await b.screens(width, height, shotScale);
          screens = whole.shots.map((data, i) => ({ type: 'image', mediaType: 'image/png', data: data.toString('base64'), name: `screen ${i + 1} of ${whole.total}`, detail: 'high' as const }));
          shown = whole.total === 1
            ? `the whole page fits this screen, screenshot attached${at}`
            : whole.total <= screens.length
              ? `the whole page, ${whole.pageHeight} px tall, attached${at} as its ${whole.total} screens from top to bottom`
              : `the page is ${whole.pageHeight} px tall, ${whole.total} screens: the first ${screens.length} are attached${at}, the rest begins ${screens.length * whole.step} px down`;
        } else if (wantImages && pureInspect) {
          shown = 'no new screenshot on js/measure';
        } else if (wantImages) {
          const fullShot = await b.capture(width, height, shotScale);
          const prevShot = b.rememberShot(`${page.url}|${width}x${height}@${shotScale}`, fullShot);
          const diff = prevShot ? diffPngFrames(prevShot, fullShot) : null;
          if (diff) {
            if (diff.changedPixels === 0) {
              facts = [facts, 'Visual diff: 0% changed (pixel-identical to previous shot).'].filter(Boolean).join('\n');
              if (input.diffOnly) {
                shown = 'pixel-identical to previous shot, screenshot omitted';
              } else {
                image = { type: 'image', mediaType: 'image/png', data: fullShot.toString('base64'), name: 'page.png', detail: 'high' as const };
                shown = `screenshot attached${at}`;
              }
            } else if (input.diffOnly && diff.box && diff.changedPct <= 45) {
              const pad = Math.round(36 * shotScale);
              const cx = Math.max(0, Math.floor((diff.box[0] - pad) / shotScale));
              const cy = Math.max(0, Math.floor((diff.box[1] - pad) / shotScale));
              const cw = Math.min(width - cx, Math.ceil((diff.box[2] + pad * 2) / shotScale));
              const ch = Math.min(height - cy, Math.ceil((diff.box[3] + pad * 2) / shotScale));
              const cropped = await b.captureRegion(cx, cy, Math.max(16, cw), Math.max(16, ch), shotScale);
              image = { type: 'image', mediaType: 'image/png', data: cropped.toString('base64'), name: `diff [${cx},${cy} ${cw}×${ch}]`, detail: 'high' as const };
              facts = [facts, `Visual diff: ${diff.changedPct}% pixels changed in [${cx}, ${cy}, ${cw}×${ch}].`].filter(Boolean).join('\n');
              shown = `dirty-region crop [${cx},${cy} ${cw}×${ch}] attached${at}`;
            } else {
              if (diff.box) {
                const bx = Math.round(diff.box[0] / shotScale), by = Math.round(diff.box[1] / shotScale);
                const bw = Math.round(diff.box[2] / shotScale), bh = Math.round(diff.box[3] / shotScale);
                facts = [facts, `Visual diff: ${diff.changedPct}% pixels changed in [${bx}, ${by}, ${bw}×${bh}].`].filter(Boolean).join('\n');
              }
              image = { type: 'image', mediaType: 'image/png', data: fullShot.toString('base64'), name: 'page.png', detail: 'high' as const };
              shown = `screenshot attached${at}`;
            }
          } else {
            image = { type: 'image', mediaType: 'image/png', data: fullShot.toString('base64'), name: 'page.png', detail: 'high' as const };
            shown = `screenshot attached${at}`;
          }
        } else if (silentShot && outAbs) {
          shown = 'no screenshot attached';
        }
      } catch (e) {
        ctx.signal.throwIfAborted();
        failure ||= `Observation failed: ${(e as Error).message}. Inspect the page before repeating any acknowledged action.`;
      }
      const log = b.takeLog();
      const events = b.takeEvents();
      const zooms = wantImages ? b.takeZooms() : (b.takeZooms(), []);
      const lines = [
        `${page.title ? `"${page.title}" · ` : ''}${page.url} at ${width}×${height}${shown ? ` (${shown})` : ''}${b.visible ? ' in a window on screen' : ''}`,
        done.length ? `Done: ${done.join('; ').replace(/drew a stroke(?:; drew a stroke)+/g, m => `drew ${m.split('; ').length} strokes`)}.` : '',
        failure ? `Stopped: ${failure}` : '',
        events.length ? `Also: ${events.join('; ')}.` : '',
        log.length ? `Page reported:\n${log.map((l) => `  ${l}`).join('\n')}` : 'No console errors or failed requests.',
        ...fileOriginNotes(page.url, failure ? [...log, failure] : log),
        tabs.length > 1 ? `Tabs (* is this one): ${tabs.join('; ')}` : '',
        textLayout,
        page.text ? `Page text:\n${page.text}` : facts,
        b.formatElements(elements, page.url, !failure),
      ].filter(Boolean);
      return {
        content: lines.join('\n'),
        isError: !!failure,
        images: image || screens.length || zooms.length ? [...(image ? [image] : []), ...screens, ...zooms] : undefined,
        display: { kind: 'shot', url: page.url || input.url || '', width, height },
      };
    });
  },
};
