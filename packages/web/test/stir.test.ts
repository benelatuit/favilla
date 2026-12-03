import { describe, expect, it } from 'vitest';
import { createStir, GRACE_MS, type ClaimSpec, type Mover, type StirEnv } from '../src/lib/stir';

/** A page of stand-ins: a clock moved by hand, layers by name, places that come into view and leave it. */
function page() {
  let now = 0;
  let timers: { at: number; fn: () => void }[] = [];
  let top: Element | null = null;
  let reduced = false;
  const seen = new Map<Element, (inView: boolean) => void>();
  let layersChanged = () => {};
  let reducedChanged = () => {};
  const log: string[] = [];
  const env: StirEnv = {
    now: () => now,
    later(fn, ms) {
      const t = { at: now + ms, fn };
      timers.push(t);
      return () => {
        timers = timers.filter((x) => x !== t);
      };
    },
    soon: (fn) => queueMicrotask(fn),
    reduced: () => reduced,
    layer: (el) => (el as unknown as { layer: Element | null }).layer,
    top: () => top,
    watch(el, fn) {
      seen.set(el, fn);
      return () => seen.delete(el);
    },
    listen(layers, onReduced) {
      layersChanged = layers;
      reducedChanged = onReduced;
    },
  };
  const stir = createStir(env);
  const flush = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  /** Moves the clock on, running what falls due, in order, and what each of them sets off. */
  const advance = async (ms: number) => {
    const end = now + ms;
    await flush();
    for (;;) {
      const due = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      timers = timers.filter((t) => t !== due);
      now = due.at;
      due.fn();
      await flush();
    }
    now = end;
    await flush();
  };
  /** A place that moves: what it is told goes in the log; easing to rest and the jolt take their time on the clock. */
  const place = (name: string, layer: Element | null = null) => {
    const el = { isConnected: true, layer, name } as unknown as Element;
    const mover: Mover = {
      move: () => void log.push(`${name} moves`),
      hold(settle) {
        log.push(settle ? `${name} eases to rest` : `${name} stands`);
        return settle ? new Promise((done) => env.later(done, 320)) : Promise.resolve();
      },
      jolt() {
        log.push(`${name} jolts`);
        return new Promise((done) => env.later(done, 240));
      },
    };
    return { el, mover, claim: (spec: ClaimSpec) => stir.claim(el, spec, mover) };
  };
  return {
    stir,
    log,
    place,
    advance,
    flush,
    set top(el: Element | null) {
      top = el;
      layersChanged();
    },
    set reduced(on: boolean) {
      reduced = on;
      reducedChanged();
    },
    scroll: (el: Element, inView: boolean) => seen.get(el)?.(inView),
    /** The log since the last look, without the stands every claim starts with. */
    said() {
      const out = log.splice(0).filter((l) => !l.endsWith(' stands'));
      return out;
    },
  };
}

describe('one place moves at a time', () => {
  it('gives a running step the motion only after its grace, once the turn line has eased to rest', async () => {
    const p = page();
    const line = p.place('line');
    const step = p.place('step');
    line.claim({ kind: 'turn' });
    await p.flush();
    expect(p.said()).toEqual(['line moves']);
    step.claim({ kind: 'tool', since: 0 });
    await p.advance(GRACE_MS - 1);
    expect(p.said()).toEqual([]);
    await p.advance(1);
    expect(p.said()).toEqual(['line eases to rest']);
    expect(p.stir.holder()).toBeUndefined();
    // Nothing starts while the line is still easing out: two places never move together.
    await p.advance(319);
    expect(p.said()).toEqual([]);
    await p.advance(1);
    expect(p.said()).toEqual(['step moves']);
    expect(p.stir.holder()).toBe(step.el);
  });

  it('leaves the motion with the line when a step is over within its grace', async () => {
    const p = page();
    const line = p.place('line');
    const step = p.place('step');
    line.claim({ kind: 'turn' });
    const h = step.claim({ kind: 'tool', since: 0 });
    await p.advance(200);
    let done = false;
    h.end('settle', () => (done = true));
    await p.advance(1000);
    expect(done).toBe(true);
    expect(p.said()).toEqual(['line moves']);
  });

  it('hands the motion back to the line when the step is over, after the step has eased to rest', async () => {
    const p = page();
    const line = p.place('line');
    const step = p.place('step');
    line.claim({ kind: 'turn' });
    const h = step.claim({ kind: 'tool', since: 0 });
    await p.advance(GRACE_MS + 320);
    p.said();
    let done = false;
    h.end('settle', () => (done = true));
    await p.flush();
    expect(p.said()).toEqual(['step eases to rest']);
    expect(done).toBe(false);
    await p.advance(320);
    expect(done).toBe(true);
    expect(p.said()).toEqual(['line moves']);
  });

  it('moves only the newest of the steps running together, and the next newest when it is over', async () => {
    const p = page();
    const a = p.place('a');
    const b = p.place('b');
    const c = p.place('c');
    a.claim({ kind: 'tool', since: 0 });
    const hb = b.claim({ kind: 'tool', since: 20 });
    c.claim({ kind: 'tool', since: 10 });
    await p.advance(GRACE_MS + 20);
    expect(p.said()).toEqual(['b moves']);
    hb.end('settle', () => {});
    await p.advance(320);
    expect(p.said()).toEqual(['b eases to rest', 'c moves']);
  });

  it('goes on from where it is when wanted back before it has eased to rest', async () => {
    const p = page();
    const line = p.place('line');
    const step = p.place('step');
    line.claim({ kind: 'turn' });
    const h = step.claim({ kind: 'tool', since: 0 });
    await p.advance(GRACE_MS + 100);
    expect(p.said()).toEqual(['line moves', 'line eases to rest']);
    // The step is over before the line stands: the line moves on at once, without standing first.
    h.end('settle', () => {});
    await p.flush();
    expect(p.said()).toEqual(['line moves']);
    expect(p.stir.holder()).toBe(line.el);
  });

  it('waits for a step about to be ready rather than start the line only to stop it', async () => {
    const p = page();
    const line = p.place('line');
    const step = p.place('step');
    // The step began before this page did: it is ready 150 ms from now.
    step.claim({ kind: 'tool', since: -350 });
    line.claim({ kind: 'turn' });
    await p.flush();
    expect(p.said()).toEqual([]);
    await p.advance(150);
    expect(p.said()).toEqual(['step moves']);

    // One far from ready leaves the line to move meanwhile.
    const q = page();
    const line2 = q.place('line');
    const step2 = q.place('step');
    step2.claim({ kind: 'tool', since: 0 });
    line2.claim({ kind: 'turn' });
    await q.flush();
    expect(q.said()).toEqual(['line moves']);
  });

  it('jolts a failed step before the next moves, and lets a cancelled one go at once', async () => {
    const p = page();
    const line = p.place('line');
    const step = p.place('step');
    line.claim({ kind: 'turn' });
    const h = step.claim({ kind: 'tool', since: 0 });
    await p.advance(GRACE_MS + 320);
    p.said();
    h.end('jolt', () => {});
    await p.flush();
    expect(p.said()).toEqual(['step jolts']);
    await p.advance(240);
    expect(p.said()).toEqual(['line moves']);

    const q = page();
    const line2 = q.place('line');
    const step2 = q.place('step');
    line2.claim({ kind: 'turn' });
    const h2 = step2.claim({ kind: 'tool', since: 0 });
    await q.advance(GRACE_MS + 320);
    q.said();
    h2.end('drop', () => {});
    await q.flush();
    expect(q.said()).toEqual(['line moves']);
  });

  it('starts the next at once when the one moving is taken away', async () => {
    const p = page();
    const line = p.place('line');
    const step = p.place('step');
    line.claim({ kind: 'turn' });
    const h = step.claim({ kind: 'tool', since: 0 });
    await p.advance(GRACE_MS + 320);
    p.said();
    h.release();
    await p.flush();
    expect(p.said()).toEqual(['line moves']);
  });

  it('gives the motion to what lies on top, which owns it even with nothing to move', async () => {
    const p = page();
    const line = p.place('line');
    line.claim({ kind: 'turn' });
    await p.flush();
    expect(p.said()).toEqual(['line moves']);
    const sheet = { name: 'sheet' } as unknown as Element;
    p.top = sheet;
    await p.flush();
    expect(p.said()).toEqual(['line eases to rest']);
    await p.advance(1000);
    expect(p.said()).toEqual([]);
    // A step on the sheet moves there, at once since nothing else on the sheet would; a step on the page under it does
    // not, and once the sheet is gone it waits out its grace like any other.
    p.place('under').claim({ kind: 'tool', since: 1000 });
    p.place('on sheet', sheet).claim({ kind: 'tool', since: 1000 });
    await p.flush();
    expect(p.said()).toEqual(['on sheet moves']);
    await p.advance(GRACE_MS);
    p.top = null;
    await p.advance(320);
    expect(p.said()).toEqual(['on sheet eases to rest', 'under moves']);
  });

  it('starts a step at once when nothing else in its layer could move, rather than leave the layer standing', async () => {
    const p = page();
    const sheet = { name: 'sheet' } as unknown as Element;
    p.top = sheet;
    // On a sub-agent's sheet the line of what it does gives way to its step: the step is all that could move there.
    const line = p.place('line', sheet);
    const h = line.claim({ kind: 'turn' });
    await p.flush();
    expect(p.said()).toEqual(['line moves']);
    h.release();
    const s = p.place('step', sheet).claim({ kind: 'tool', since: 0 });
    await p.flush();
    expect(p.said()).toEqual(['step moves']);
    // Over within what would have been its grace, it eases to rest before the line that comes back moves.
    s.end('settle', () => {});
    p.place('line again', sheet).claim({ kind: 'turn' });
    await p.flush();
    expect(p.said()).toEqual(['step eases to rest']);
    await p.advance(320);
    expect(p.said()).toEqual(['line again moves']);
  });

  it('moves nothing while the system asks for less motion, and nothing off screen', async () => {
    const p = page();
    p.reduced = true;
    const line = p.place('line');
    line.claim({ kind: 'turn' });
    await p.flush();
    expect(p.said()).toEqual([]);
    expect(p.stir.holder()).toBe(line.el);
    p.reduced = false;
    expect(p.said()).toEqual(['line moves']);
    p.scroll(line.el, false);
    expect(p.log.splice(0)).toEqual(['line stands']);
    p.scroll(line.el, true);
    expect(p.said()).toEqual(['line moves']);
  });

  it('lets a step that ends off screen leave at once, with no last motion to wait for', async () => {
    const p = page();
    const line = p.place('line');
    const step = p.place('step');
    line.claim({ kind: 'turn' });
    const h = step.claim({ kind: 'tool', since: 0 });
    await p.advance(GRACE_MS + 320);
    expect(p.said()).toEqual(['line moves', 'line eases to rest', 'step moves']);
    p.scroll(step.el, false);
    expect(p.log.splice(0)).toEqual(['step stands']);
    let done = false;
    h.end('jolt', () => (done = true));
    await p.flush();
    expect(done).toBe(true);
    expect(p.said()).toEqual(['line moves']);
  });

  it('keeps the motion on a line whose run of steps goes on, and claims anew after it has stood', async () => {
    const p = page();
    const line = p.place('line');
    const head = p.place('head');
    line.claim({ kind: 'turn' });
    const h = head.claim({ kind: 'tool', since: 0 });
    await p.advance(GRACE_MS + 320);
    p.said();
    // One step over and the next begun before the head stood: it goes on moving.
    let done = 0;
    h.end('settle', () => done++);
    await p.advance(100);
    expect(p.said()).toEqual(['head eases to rest']);
    h.resume();
    await p.flush();
    expect(p.said()).toEqual(['head moves']);
    // Over for good: it stands, the line moves, and a step much later waits out its grace again.
    h.end('settle', () => done++);
    await p.advance(320);
    expect(done).toBe(1);
    expect(p.said()).toEqual(['head eases to rest', 'line moves']);
    h.update({ kind: 'tool', since: 5000 });
    await p.advance(5000 - 1240);
    h.resume();
    await p.advance(GRACE_MS - 1);
    expect(p.said()).toEqual([]);
    await p.advance(321);
    expect(p.said()).toEqual(['line eases to rest', 'head moves']);
  });
});
