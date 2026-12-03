import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createServer, type ViteDevServer } from 'vite';
import { BrowserSession, findBrowser } from '../../core/src/tools/browser';

const executable = findBrowser();
const web = fileURLToPath(new URL('../', import.meta.url));

/** A common phone, its address bar 76 px tall while it shows. */
const PHONE = { width: 390, height: 844, bar: 76, scale: 3 };

/**
 * Set in the page before a gesture: every scroll position the page's own code writes to the conversation's box, with
 * who wrote it and whether a finger was down or the scroll was still coasting then, and the frames as drawn: where an
 * entry in the middle of the view stands, the box's height, and whether a finger was down or it coasted. A finger and a
 * coast are told apart from the touches and the box's scrolling alone, so the build before the fix is measured the same
 * way.
 */
const RECORDER = `(() => {
  if (window.__touch) return true;
  const box = () => document.querySelector('.main > .scroll');
  const st = { fingers: new Map(), swept: false, coast: false, timer: 0 };
  const down = () => st.fingers.size > 0;
  const log = { on: false, writes: [], frames: [] };
  const opts = { capture: true, passive: true };
  const rest = () => { st.coast = false; clearTimeout(st.timer); };
  const quiet = () => { clearTimeout(st.timer); st.timer = setTimeout(rest, 300); };
  // A touch's end goes to the node it began on, and no further once that node has left the page (the streamed
  // paragraph drawn again under the finger): it is heard on that node.
  const forget = (id) => {
    const node = st.fingers.get(id);
    st.fingers.delete(id);
    if (!node || [...st.fingers.values()].includes(node)) return;
    node.removeEventListener('touchend', up);
    node.removeEventListener('touchcancel', up);
  };
  function up(e) {
    for (const t of e.changedTouches) forget(t.identifier);
    if (down()) return;
    if (st.swept) { st.coast = true; quiet(); }
  }
  addEventListener('touchstart', (e) => {
    if (!down()) st.swept = false;
    rest();
    for (const t of e.changedTouches) {
      st.fingers.set(t.identifier, t.target);
      for (const type of ['touchend', 'touchcancel']) t.target.addEventListener(type, up, { passive: true });
    }
  }, opts);
  document.addEventListener('scroll', (e) => { if (e.target !== box()) return; if (down()) st.swept = true; if (st.coast) quiet(); }, opts);
  document.addEventListener('scrollend', (e) => { if (e.target === box() && !down()) rest(); }, opts);
  // While the test's own coast runs, the browser's ends of each of its steps are held back from the page.
  let coasting = null;
  addEventListener('scrollend', (e) => { if (coasting && !coasting.ending && e.target === box()) e.stopImmediatePropagation(); }, { capture: true });
  addEventListener('touchstart', () => { coasting = null; }, opts);

  const proto = Element.prototype;
  const top = Object.getOwnPropertyDescriptor(proto, 'scrollTop');
  const by = proto.scrollBy;
  const who = () => (new Error().stack || '').split('\\n').slice(1).filter((l) => !l.includes('<anonymous>')).slice(0, 3).map((l) => {
    const m = /at (?:(.+?) \\()?(?:.*\\/)?([^/?:]+)(?:\\?[^:]*)?:(\\d+):\\d+\\)?$/.exec(l.trim());
    return m ? (m[1] ? m[1] + ' ' : '') + m[2] + ':' + m[3] : l.trim();
  }).join(' < ');
  const note = (el, from, how) => {
    if (!log.on || el !== box()) return;
    log.writes.push({ t: performance.timeOrigin + performance.now(), how, from, to: top.get.call(el), by: who(), down: down(), coast: st.coast });
  };
  Object.defineProperty(proto, 'scrollTop', {
    configurable: true, enumerable: top.enumerable,
    get() { return top.get.call(this); },
    set(v) { const from = top.get.call(this); top.set.call(this, v); note(this, from, 'scrollTop'); },
  });
  for (const name of ['scrollTo', 'scroll', 'scrollBy']) {
    const f = proto[name];
    proto[name] = function (...a) { const from = top.get.call(this); const r = f.apply(this, a); note(this, from, name); return r; };
  }
  const into = proto.scrollIntoView;
  proto.scrollIntoView = function (...a) {
    const b = box(); const from = b ? top.get.call(b) : 0; const r = into.apply(this, a);
    if (b && Math.abs(top.get.call(b) - from) > 0.5) note(b, from, 'scrollIntoView');
    return r;
  };

  let ref = null; let refTop = null; let refN = 0;
  const pick = (b) => {
    const r = b.getBoundingClientRect(); const mid = r.top + r.height / 2; let best = null;
    const tl = b.querySelector('.timeline');
    for (const c of tl ? tl.children : []) {
      const cr = c.getBoundingClientRect();
      if (cr.height <= 0) continue;
      if (cr.top <= mid) best = c;
      if (cr.bottom >= mid && best) break;
    }
    return best;
  };
  const tick = () => {
    const b = box();
    if (b && log.on) {
      const r = b.getBoundingClientRect();
      let moved = null;
      if (ref && ref.isConnected) { const t = ref.getBoundingClientRect().top; moved = t - refTop; refTop = t; }
      if (!ref || !ref.isConnected || refTop < r.top - 200 || refTop > r.bottom + 200) { ref = pick(b); refTop = ref ? ref.getBoundingClientRect().top : null; refN++; }
      log.frames.push({ t: performance.timeOrigin + performance.now(), moved, n: refN, st: top.get.call(b), ch: b.clientHeight, sh: b.scrollHeight, down: down(), coast: st.coast });
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  window.__touch = {
    start() { log.writes.length = 0; log.frames.length = 0; ref = null; log.on = true; },
    // The coast after a flick, as the page sees one: the box scrolls on with no finger, slower each frame, into whatever
    // has arrived, until it stops or meets an edge, and only then comes a scrollend. A headless browser lifts a touch
    // without a coast, so the test makes it, unrecorded.
    coast(v) {
      const b = box();
      const c = coasting = { ending: false };
      const step = () => {
        if (coasting !== c) return;
        const from = top.get.call(b);
        by.call(b, { top: v, behavior: 'instant' });
        v *= 0.94;
        if (Math.abs(v) >= 1 && Math.abs(top.get.call(b) - from) >= 0.5) return requestAnimationFrame(step);
        c.ending = true;
        b.dispatchEvent(new Event('scrollend'));
        coasting = null;
      };
      requestAnimationFrame(step);
    },
    stop() { log.on = false; return { writes: log.writes, frames: log.frames }; },
  };
  return true;
})()`;

interface Frame { t: number; moved: number | null; n: number; st: number; ch: number; sh: number; down: boolean; coast: boolean }
interface Write { t: number; how: string; from: number; to: number; by: string; down: boolean; coast: boolean }
/** Where the test put the finger and when, on the page's clock; `null` once it has lifted. */
interface Finger { t: number; y: number | null }

/**
 * Writes while a finger is down or the scroll coasts, and jumps: a frame in which the conversation moved against the
 * finger, moved once the finger had stood still for four frames, or went more than the finger and a frame's lag; while
 * it coasts, a frame that turns back or goes faster than the one before. A frame in which the box changed height (the
 * address bar) is the browser's own move and is counted apart, with the one after it. The finger is the test's own
 * record: while the view scrolls the browser hands the page a touch move only every 200 ms.
 */
function count(frames: Frame[], writes: Write[], fingers: Finger[]) {
  const r = { writesTouch: 0, writesCoast: 0, jumpsTouch: 0, jumpsCoast: 0, worst: 0, resized: 0, moved: 0, writers: [] as string[], seen: [] as string[] };
  for (const w of writes) {
    if (!w.down && !w.coast) continue;
    if (w.down) r.writesTouch++;
    else r.writesCoast++;
    if (!r.writers.includes(w.by)) r.writers.push(w.by);
  }
  let fdir = 0;
  let still = 0;
  let movedAt = -1e9;
  let prev = 0;
  let resizedAt = -9;
  // The finger's last few steps: a touch and the scroll it makes are drawn a frame apart at times, or two at once.
  const steps: number[] = [];
  let k = -1;
  // Before it comes down, the finger is where it will: a first move sent before the page has drawn the touch is still
  // a move of the finger's.
  const fingerAt = (t: number) => {
    while (k + 1 < fingers.length && fingers[k + 1].t <= t) k++;
    return k >= 0 ? fingers[k].y : (fingers[0]?.y ?? null);
  };
  let py = frames.length ? fingerAt(frames[0].t) : null;
  for (let i = 1; i < frames.length; i++) {
    const f = frames[i];
    const p = frames[i - 1];
    const y = fingerAt(f.t);
    const finger = y !== null && py !== null ? y - py : null;
    py = y;
    steps.push(Math.abs(finger ?? 0));
    if (steps.length > 3) steps.shift();
    if (finger) {
      fdir = Math.sign(finger);
      still = 0;
      movedAt = f.t;
    } else if (f.down) still++;
    if (f.ch !== p.ch) resizedAt = i;
    if (f.moved === null) continue;
    if (i - resizedAt <= 1) {
      r.resized++;
      continue;
    }
    const c = f.moved;
    r.moved += Math.abs(c);
    let jump = false;
    if (f.down && p.down && y !== null) {
      const against = Math.abs(c) > 2 && fdir !== 0 && Math.sign(c) === -fdir;
      // The finger still for four frames: what it moved last has been drawn by then.
      const drift = f.t - movedAt > 66 && Math.abs(c) > 2;
      const surge = Math.abs(c) > 2 * Math.max(...steps) + 24;
      jump = against || drift || surge;
      if (jump) r.jumpsTouch++;
    } else if (!f.down && (f.coast || p.coast)) {
      const back = Math.abs(c) > 2 && prev !== 0 && Math.sign(c) === -Math.sign(prev);
      // A coast only slows: a frame that goes faster than the one before it was pushed.
      const lurch = Math.abs(c) > Math.abs(prev) + Math.max(6, Math.abs(prev) * 0.3);
      jump = back || lurch;
      if (jump) r.jumpsCoast++;
    }
    if (jump) r.worst = Math.max(r.worst, Math.round(Math.abs(c)));
    if (jump && r.seen.length < 12) r.seen.push(`#${i} ${f.down ? 'down' : 'coast'} moved ${c.toFixed(1)} finger ${finger?.toFixed(1)} dir ${fdir} still ${still} steps ${steps.map((x) => x.toFixed(0)).join('/')} st ${p.st.toFixed(0)}->${f.st.toFixed(0)}`);
    if (Math.abs(c) > 0.5) prev = c;
  }
  return r;
}

/**
 * A finger's move by `dy` px over `ms`; a flick by `dy` px in `count` moves, lifted, and the view coasting on from
 * `speed` px a frame; a pause; the bar; a lift.
 */
type Step = ['move', number, number] | ['flick', number, number, number] | ['hold', number] | ['bar', boolean] | ['up'];
type Start = 'end' | 'mid' | 'near' | 'top' | 'shown';

/**
 * Each gesture from where it starts (for `near` and `shown`, how far above the end of what is drawn), at which height of
 * the screen, and whether it leaves the view at the end; `long` ones need the long conversation. A finger moving down
 * the screen takes the view back to what came before.
 */
const GESTURES: Record<string, { start: Start; from?: number; at: number; steps: Step[]; ends: 'end' | 'away'; long?: boolean }> = {
  // Up from the end a little, down to it again and past it, the address bar coming back while the finger rests there,
  // then up again to read: the finger never lifts.
  'a drag away from the end and back': {
    start: 'end', at: 420, ends: 'away',
    steps: [['move', 150, 250], ['hold', 120], ['move', -260, 300], ['move', -260, 300], ['hold', 150], ['bar', true], ['hold', 120], ['move', 160, 300], ['hold', 150], ['bar', false], ['hold', 100], ['up']],
  },
  // From a little above the end down to it and past it, the bar coming and going while the finger rests there.
  'a drag down to the end': {
    start: 'near', from: 300, at: 620, ends: 'end',
    steps: [['move', -300, 300], ['move', -300, 300], ['hold', 120], ['bar', true], ['hold', 150], ['bar', false], ['hold', 120], ['up']],
  },
  'a drag in the middle': {
    start: 'mid', at: 520, ends: 'away',
    steps: [['move', -110, 200], ['bar', true], ['move', -110, 200], ['hold', 100], ['move', 120, 200], ['bar', false], ['hold', 150], ['up']],
  },
  // A flick that coasts the rest of the way and stops on the end, the bar going and coming back as it coasts.
  'a fling to the end': {
    start: 'near', from: 700, at: 620, ends: 'end',
    steps: [['flick', -240, 6, 40], ['hold', 160], ['bar', true], ['hold', 200], ['bar', false]],
  },
  // In a long conversation, a flick that coasts up to where the part before is drawn on its own.
  'a fling to the top': {
    start: 'top', at: 300, ends: 'away', long: true,
    steps: [['flick', 260, 6, 40], ['hold', 160], ['bar', true], ['hold', 200], ['bar', false]],
  },
  // Shown far back, as find or the outline shows a place, the drawn part is a stretch without the end: a drag down to
  // where the end is drawn again leaves the reader where the finger left them.
  'a drag down to where the end is drawn again': {
    start: 'shown', from: 500, at: 620, ends: 'away', long: true,
    steps: [['move', -300, 300], ['move', -300, 300], ['hold', 150], ['up']],
  },
};

const CASES: [string, 'short' | 'long90', boolean, string][] = [];
for (const view of ['short', 'long90'] as const)
  for (const live of [false, true])
    for (const g of Object.keys(GESTURES))
      if (view === 'long90' || !GESTURES[g].long) CASES.push([`${g}, ${view === 'short' ? 'a short session' : '90 turns'}, ${live ? 'while a reply streams' : 'idle'}`, view, live, g]);

describe.runIf(!!executable)('a conversation dragged on a phone', () => {
  let home: string;
  let vite: ViteDevServer;
  let browser: BrowserSession;
  let url: string;
  let n = 0;
  const js = <T,>(source: string) => browser.evaluate<T>(source);
  const wait = (source: string, timeout = 6000) => vi.waitFor(async () => expect(await js(source), source).toBeTruthy(), { timeout, interval: 30 });
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const send = (method: string, params: object) => browser['send'](method, params);
  const phone = (bar: boolean) => send('Emulation.setDeviceMetricsOverride', { width: PHONE.width, height: bar ? PHONE.height - PHONE.bar : PHONE.height, deviceScaleFactor: PHONE.scale, mobile: true });
  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', y = 0) =>
    send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x: 200, y, id: 1, radiusX: 4, radiusY: 4, force: 1 }] });

  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-ui-touch-'));
    process.env.FAVILLA_HOME = home;
    vite = await createServer({
      root: web, configFile: false, cacheDir: path.join(home, 'vite'),
      oxc: { jsx: { runtime: 'automatic' } },
      server: { host: '127.0.0.1', port: 0, hmr: false },
      plugins: [{
        name: 'test page',
        configureServer(server) {
          server.middlewares.use((req, res, next) => {
            if (!req.url?.startsWith('/fixture?')) return next();
            res.setHeader('Content-Type', 'text/html');
            // The app's own viewport line: without it a phone lays the page out 980 px wide.
            res.end('<!doctype html><html lang="en"><meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover"><div id="root"></div><script type="module" src="/test/ui-work.fixture.ts"></script>');
          });
        },
      }],
    });
    await vite.listen();
    url = `http://127.0.0.1:${(vite.httpServer!.address() as AddressInfo).port}/fixture`;
    browser = new BrowserSession(executable!, false, { visible: false, downloadDir: home });
    await browser.start();
    await browser.viewport(PHONE.width, PHONE.height);
  }, 30_000);

  afterAll(async () => {
    const child = browser && (Reflect.get(browser, 'child') as ChildProcess | null);
    const closed = child && child.exitCode === null ? once(child, 'close') : null;
    browser?.close();
    await closed;
    await vite?.close();
    if (home) fs.rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  });

  it.each(CASES)('%s: nothing moves the view under the finger or as it coasts', async (name, view, live, g) => {
    const gesture = GESTURES[g];
    await browser.open(`${url}?test=${++n}&window`);
    await phone(false);
    // At this width the panel is a drawer: the whole app is drawn once the page's class says so.
    await wait('!!document.querySelector(".app.drawer-panel") && typeof fixture === "object"', 20_000);
    await js(`fixture.open(${JSON.stringify(view)})`);
    await wait('!!document.querySelector(".main > .scroll .timeline .answer")');
    await wait('fixture.gap() <= 1');
    await js(RECORDER);
    if (gesture.start === 'shown') {
      const drawnAgain = '!!document.querySelector("[data-find^=long90-reply-89]")';
      await js('fixture.showBlock("long90-user-10")');
      await wait(`!!document.querySelector("[data-find=long90-user-10]") && !!document.querySelector(".earlier.later") && !${drawnAgain}`);
      // Shown, the place is put in view once more a moment later. Then down to the stretch's foot, as a reader reads on:
      // a part more is drawn below it, and the end still is not. The next part reached is the end's.
      await pause(200);
      await js('fixture.scroll(1e6)');
      await wait('!!document.querySelector("[data-find=long90-user-50]")');
      await pause(200);
      expect(await js(`!!document.querySelector(".earlier.later") && !${drawnAgain}`), 'the end is not drawn yet').toBe(true);
    }
    if (gesture.start !== 'end') {
      // Away from the end as a reader gets there, by a turn of the wheel, then to the place the gesture starts from.
      const fromEnd = `b.scrollTop = b.scrollHeight - b.clientHeight - ${gesture.from ?? 520}`;
      const to = { mid: 'b.scrollTop = (b.scrollHeight - b.clientHeight) / 2', near: fromEnd, shown: fromEnd, top: 'b.scrollTop = 900' }[gesture.start];
      await js(`(() => { const b = document.querySelector(".main > .scroll"); b.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true })); ${to}; })()`);
      await pause(300);
    }
    const before = await js<number>('fixture.gap()');
    await js('__touch.start()');
    if (live) await js('fixture.stream(50)');
    await pause(250);

    // Where the finger is, on the page's clock, from just before the browser is sent it: no frame can draw a move before
    // that. Each page's clock stands apart from the test's by its own few milliseconds: it is read across the quickest
    // of a few round trips.
    let offset = 0;
    let trip = Infinity;
    for (let i = 0; i < 5; i++) {
      const a = Date.now();
      const page = await js<number>('performance.timeOrigin + performance.now()');
      const b = Date.now();
      if (b - a < trip) [trip, offset] = [b - a, page - (a + b) / 2];
    }
    const fingers: Finger[] = [];
    const put = async (type: 'touchStart' | 'touchMove' | 'touchEnd', at = 0) => {
      const t = Date.now() + offset - trip / 2 - 1;
      await touch(type, at);
      fingers.push({ t, y: type === 'touchEnd' ? null : at });
    };
    let y = gesture.at;
    await put('touchStart', y);
    for (const step of gesture.steps) {
      if (step[0] === 'move') {
        const [, dy, ms] = step;
        const steps = Math.max(1, Math.round(ms / 16));
        for (let i = 1; i <= steps; i++) {
          await put('touchMove', y + (dy * i) / steps);
          await pause(16);
        }
        y += dy;
      } else if (step[0] === 'flick') {
        // As fast as the browser takes them and lifted at once, the view going on the way the finger sent it.
        const [, dy, count, speed] = step;
        for (let i = 1; i <= count; i++) await put('touchMove', y + (dy * i) / count);
        y += dy;
        await put('touchEnd');
        await js(`__touch.coast(${-Math.sign(dy) * speed})`);
      } else if (step[0] === 'hold') await pause(step[1]);
      else if (step[0] === 'bar') await phone(step[1]);
      else await put('touchEnd');
    }
    // The coast and the rest after it.
    await pause(1500);
    let after = await js<number>('fixture.gap()');
    if (gesture.ends === 'end') {
      // At rest on the end, the view follows again.
      if (!live) await js('fixture.stream(50)');
      await pause(600);
      after = await js<number>('fixture.gap()');
    }
    await js('fixture.stopStream()');
    const { writes, frames } = await js<{ writes: Write[]; frames: Frame[] }>('__touch.stop()');
    await phone(false);
    const r = count(frames, writes, fingers);
    const held = writes.filter((w) => w.down || w.coast).slice(0, 6).map((w) => `${w.down ? 'down' : 'coast'} ${w.how} ${Math.round(w.from)}->${Math.round(w.to)} by ${w.by}`);
    // For comparing builds: every case's figures, passed or not, one line each.
    if (process.env.VITEST_TOUCH_LOG) {
      const line = { name, before: Math.round(before), after: Math.round(after), frames: frames.length, writes: writes.length, ...r, moved: Math.round(r.moved), held, clock: `${offset.toFixed(1)} +- ${trip / 2}` };
      fs.appendFileSync(process.env.VITEST_TOUCH_LOG, JSON.stringify(line) + '\n');
    }
    expect(r.moved, 'the gesture moved the view').toBeGreaterThan(100);
    expect(r.writesTouch, held.join(' | ')).toBe(0);
    expect(r.writesCoast, held.join(' | ')).toBe(0);
    expect(r.jumpsTouch, r.seen.join(' | ')).toBe(0);
    expect(r.jumpsCoast, r.seen.join(' | ')).toBe(0);
    // Left on the end, it follows what arrives; left above it, it stays where the finger left it.
    if (gesture.ends === 'end') expect(after).toBeLessThanOrEqual(2);
    else expect(after).toBeGreaterThan(24);
  }, 30_000);
});
