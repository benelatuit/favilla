/**
 * The time kernel of a step's pixel icon: how long things take, the way home from any moment of a loop, the status
 * marks laid over the icon, and the state machine of one icon. Pure: no DOM, no clock, no timer. Every time is passed
 * in, in ms, so the same moment always gives the same picture. Ported from the approved studio (lifecycle.js).
 *
 * The motion contract, met by every kind in pixel-tools.ts:
 *   motion.period      one loop, the pen's beat
 *   motion.arm         the moment of the loop a step waiting for approval holds at
 *   motion.rest()      the still icon
 *   motion.frame(t)    the loop at t ms, the still icon at 0 and at `period`
 *   motion.settle(t)   the way home from t: frame(0) is motion.frame(t), frame(duration) the still icon
 *
 * States:
 *   idle -START-> running -DONE|FAIL-> settling -> stamping -> done | failed
 *   idle -WAIT-> waiting -ALLOW-> releasing -> running, on from `arm`
 *                waiting -DENY-> settling -> stamping -> denied
 *   running -STOP-> settling -> idle        handed over or called off: no stamp
 *   settling -START-> running               wanted back: on from the moment the way home has reached
 */

/** One beat, the pen's (components/Pen.tsx): every motion loops on it. */
export const BEAT_MS = 1800;

export const TIMING = Object.freeze({
  period: BEAT_MS,
  /** The way home, paced by how many cells still have to change: from `min` to `max` ms, starting at m0 times the pace. */
  travel: Object.freeze({ base: 60, perCell: 0.8, min: 90, max: 420, m0: 1.5 }),
  /** A step done: the icon pressed a cell down, and the spark lit at its corner. */
  stamp: Object.freeze({ duration: 260, pressEnd: 90, sparkFrom: 60, sparkPeak: 120, sparkFall: 200 }),
  /** A step failed: its mark comes in faint, then whole, with one press. */
  fail: Object.freeze({ duration: 380, faintFrom: 90, fullFrom: 180, pressFrom: 180, pressEnd: 280 }),
  /** A step denied: its bar comes in faint, then whole. */
  deny: Object.freeze({ duration: 220, fullFrom: 110 }),
  /** Waiting for approval: the corner clamps close, and open again as the step is allowed. */
  clamp: Object.freeze({ inMs: 180, releaseMs: 160 }),
  /** From one step standing to the next one starting, when the motion is handed on. */
  handoverGap: 80,
});

export type Home = 'forward' | 'reverse' | 'nearest' | 'forwardOnly';
export type Phase = 'idle' | 'running' | 'waiting' | 'releasing' | 'settling' | 'stamping' | 'done' | 'failed' | 'denied';
export type Outcome = 'idle' | 'done' | 'failed' | 'denied';
export type MachineEvent = 'START' | 'WAIT' | 'ALLOW' | 'DENY' | 'DONE' | 'FAIL' | 'STOP' | 'RESET';

export const TERMINAL: readonly Phase[] = Object.freeze(['idle', 'done', 'failed', 'denied']);

// ---- Maths ----------------------------------------------------------------------------------------------------------

export const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);
export const mod = (v: number, m: number) => ((v % m) + m) % m;
/** How far t has gone through [a, b], 0 to 1. */
export const span = (t: number, a: number, b: number) => clamp((t - a) / (b - a), 0, 1);

export const ease = Object.freeze({
  linear: (u: number) => u,
  outCubic: (u: number) => 1 - (1 - u) ** 3,
  inOutCubic: (u: number) => (u < 0.5 ? 4 * u * u * u : 1 - (-2 * u + 2) ** 3 / 2),
  /** 0 to 1, leaving at speed m0 and arriving at rest. */
  hermite: (u: number, m0: number) => (u * u * u - 2 * u * u + u) * m0 + (-2 * u * u * u + 3 * u * u),
});

export interface TravelTable {
  /** odometer[k]: the cells changed between the loop's start and k × step ms, counted frame to frame. */
  odometer: readonly number[];
  /** The indexes whose frame is the still icon, ascending, first and last included. */
  rests: readonly number[];
  step: number;
}

export interface TravelPlan {
  duration: number;
  direction: 'forward' | 'reverse';
  /** The loop moment shown s ms into the way home. */
  loopTimeAt(s: number): number;
}

/**
 * The way home along the motion's own timeline, to the nearest moment it stands as the still icon, so every frame on
 * the way is a frame the motion draws. Progress is counted in changed cells, not in ms: a pause in the loop is passed
 * at once, each screen refresh moves about as many cells, and the end slows into rest.
 */
export function travelPlan({ odometer, step, rests, t, home = 'forward' }: TravelTable & { t: number; home?: Home }): TravelPlan {
  const last = odometer.length - 1;
  const i = clamp(Math.floor(t / step), 0, last);
  let ahead = last;
  let behind = 0;
  for (const r of rests) {
    if (r >= i) {
      ahead = r;
      break;
    }
  }
  for (let k = rests.length - 1; k >= 0; k--) {
    if (rests[k] <= i) {
      behind = rests[k];
      break;
    }
  }
  const fd = odometer[ahead] - odometer[i];
  const bd = odometer[i] - odometer[behind];
  let forward: boolean;
  if (home === 'forward' || home === 'forwardOnly') forward = home === 'forwardOnly' || !(bd < fd * 0.5);
  else if (home === 'reverse') forward = fd < bd * 0.5;
  else forward = fd <= bd;
  const dist = forward ? fd : bd;
  const { base, perCell, min, max, m0 } = TIMING.travel;
  const duration = Math.round(clamp(base + dist * perCell, min, max));
  const target = (forward ? ahead : behind) * step;
  const loopTimeAt = (s: number) => {
    const u = clamp(s / duration, 0, 1);
    if (u >= 1) return target;
    const p = ease.hermite(u, m0) * dist;
    if (p <= 0) return t;
    let j = i;
    if (forward) {
      while (j < ahead && odometer[j + 1] - odometer[i] <= p) j++;
      return Math.max(t, j * step);
    }
    while (j > behind && odometer[i] - odometer[j - 1] <= p) j--;
    return Math.min(t, j * step);
  };
  return { duration, direction: forward ? 'forward' : 'reverse', loopTimeAt };
}

// ---- The status marks -----------------------------------------------------------------------------------------------

/**
 * What is laid over the icon, in the rim the stage keeps for it.
 *   clamp   0 none, 1 half closed, 2 closed
 *   press   the icon a cell down
 *   spark   0 none, 1 its core, 2 with its arms
 *   mark    a failed or denied step's mark, faint (1), coming in (2) or whole (3)
 *   live    a step running with motion reduced
 */
export interface Overlay {
  clamp: 0 | 1 | 2;
  press: 0 | 1;
  spark: 0 | 1 | 2;
  mark: { kind: 'fail' | 'deny'; level: 1 | 2 | 3 } | null;
  live: boolean;
}

export const NO_OVERLAY: Readonly<Overlay> = Object.freeze({ clamp: 0, press: 0, spark: 0, mark: null, live: false });
export const overlay = (patch: Partial<Overlay>): Overlay => ({ ...NO_OVERLAY, ...patch });
/** An overlay as a short string, so a painter can tell whether it changed. */
export const overlayKey = (o: Overlay) => `${o.clamp}${o.press}${o.spark}${o.mark ? o.mark.kind + o.mark.level : '-'}${o.live ? 1 : 0}`;

export function stampOverlay(outcome: Outcome, s: number): Overlay {
  if (outcome === 'failed') {
    const f = TIMING.fail;
    return overlay({ mark: { kind: 'fail', level: s < f.faintFrom ? 1 : s < f.fullFrom ? 2 : 3 }, press: s >= f.pressFrom && s < f.pressEnd ? 1 : 0 });
  }
  if (outcome === 'denied') return overlay({ mark: { kind: 'deny', level: s < TIMING.deny.fullFrom ? 1 : 3 } });
  const k = TIMING.stamp;
  return overlay({ press: s < k.pressEnd ? 1 : 0, spark: s < k.sparkFrom ? 0 : s < k.sparkPeak ? 1 : s < k.sparkFall ? 2 : 1 });
}

export const stampDuration = (outcome: Outcome) => (outcome === 'failed' ? TIMING.fail.duration : outcome === 'denied' ? TIMING.deny.duration : TIMING.stamp.duration);

export function finalOverlay(phase: Phase): Overlay {
  if (phase === 'failed') return overlay({ mark: { kind: 'fail', level: 3 } });
  if (phase === 'denied') return overlay({ mark: { kind: 'deny', level: 3 } });
  return NO_OVERLAY;
}

// ---- One icon's state machine ---------------------------------------------------------------------------------------

export interface SettlePlan<F> {
  duration: number;
  direction: 'forward' | 'reverse' | 'rest';
  frame(s: number): F;
  /** The loop moment shown s ms into the way home. */
  loopTimeAt(s: number): number;
}

export interface Motion<F> {
  period: number;
  arm: number;
  rest(): F;
  frame(t: number): F;
  settle(t: number): SettlePlan<F>;
}

export interface View<F> {
  phase: Phase;
  outcome: Outcome | null;
  frame: F;
  overlay: Overlay;
  /** The loop moment shown, and the ms since the phase began. */
  t: number;
  s: number;
}

export interface Machine<F> {
  readonly motion: Motion<F>;
  readonly phase: Phase;
  readonly since: number;
  readonly outcome: Outcome | null;
  readonly origin: number;
  send(event: MachineEvent, now: number): void;
  /** Takes the automatic steps due by `now`, each at its exact moment, so a late frame never changes the outcome. */
  advance(now: number): void;
  view(now: number): View<F>;
  /** Whether the picture changes after `now`: with nothing changing the frame loop can stop. */
  isMoving(now: number): boolean;
  isBusy(): boolean;
}

/** @param reduced whether motion is reduced: the icon stands still, marked live while it runs, and ends at once. */
export function createMachine<F>(motion: Motion<F>, opts: { reduced?: () => boolean } = {}): Machine<F> {
  const reduced = opts.reduced ?? (() => false);
  let phase: Phase = 'idle';
  let since = 0;
  let outcome: Outcome | null = null;
  let plan: (SettlePlan<F> & { from: number }) | null = null;
  let origin = 0;

  const go = (next: Phase, at: number) => {
    phase = next;
    since = at;
  };
  const loopTime = (now: number) => mod(now - origin, motion.period);

  function startSettle(t: number, end: Outcome, now: number) {
    outcome = end;
    if (reduced()) {
      plan = null;
      go(end, now);
      return;
    }
    plan = { ...motion.settle(t), from: t };
    go('settling', now);
  }

  function advance(now: number) {
    for (let guard = 0; guard < 6; guard++) {
      const s = now - since;
      if (phase === 'releasing') {
        const len = reduced() ? 0 : TIMING.clamp.releaseMs;
        if (s < len) return;
        const at = since + len;
        // On from the moment it held at: the loop carries on where the waiting icon stood.
        origin = at - motion.arm;
        go('running', at);
      } else if (phase === 'settling' && plan) {
        if (s < plan.duration) return;
        const at = since + plan.duration;
        go(outcome === 'idle' ? 'idle' : 'stamping', at);
      } else if (phase === 'stamping' && outcome) {
        const len = stampDuration(outcome);
        if (s < len) return;
        go(outcome, since + len);
      } else return;
    }
  }

  function send(event: MachineEvent, now: number) {
    advance(now);
    const p = phase;
    const holding = p === 'waiting' || p === 'releasing';
    if (event === 'START') {
      if (p === 'running' || p === 'releasing') return;
      if (p === 'settling' && plan) {
        // Wanted back on its way home: on from the moment the way home has reached, which is the picture showing.
        const at = plan.loopTimeAt(now - since);
        outcome = null;
        plan = null;
        origin = now - at;
        go('running', now);
        return;
      }
      outcome = null;
      plan = null;
      origin = now;
      go('running', now);
    } else if (event === 'WAIT') {
      outcome = null;
      plan = null;
      go('waiting', now);
    } else if (event === 'ALLOW') {
      if (p === 'waiting') go('releasing', now);
      advance(now);
    } else if (event === 'DENY') {
      if (holding) startSettle(motion.arm, 'denied', now);
    } else if (event === 'DONE' || event === 'FAIL' || event === 'STOP') {
      const end: Outcome = event === 'DONE' ? 'done' : event === 'FAIL' ? 'failed' : 'idle';
      if (p === 'running') startSettle(reduced() ? 0 : loopTime(now), end, now);
      else if (holding) startSettle(motion.arm, end, now);
      else if (event === 'FAIL' && (p === 'idle' || p === 'done')) {
        // A step that failed while it stood: its mark comes in all the same.
        outcome = 'failed';
        go(reduced() ? 'failed' : 'stamping', now);
      }
    } else if (event === 'RESET') {
      outcome = null;
      plan = null;
      go('idle', now);
    }
  }

  function view(now: number): View<F> {
    advance(now);
    const still = reduced();
    const s = now - since;
    switch (phase) {
      case 'running': {
        const t = loopTime(now);
        return { phase, outcome, t, s, frame: still ? motion.rest() : motion.frame(t), overlay: still ? overlay({ live: true }) : NO_OVERLAY };
      }
      case 'waiting': {
        const c = TIMING.clamp;
        return { phase, outcome, t: motion.arm, s, frame: still ? motion.rest() : motion.frame(motion.arm), overlay: overlay({ clamp: still || s >= c.inMs / 2 ? 2 : 1 }) };
      }
      case 'releasing':
        return { phase, outcome, t: motion.arm, s, frame: motion.frame(motion.arm), overlay: overlay({ clamp: s < TIMING.clamp.releaseMs / 2 ? 2 : 1 }) };
      case 'settling':
        return { phase, outcome, t: plan ? plan.from : 0, s, frame: plan ? plan.frame(s) : motion.rest(), overlay: NO_OVERLAY };
      case 'stamping':
        return { phase, outcome, t: 0, s, frame: motion.rest(), overlay: outcome ? stampOverlay(outcome, s) : NO_OVERLAY };
      default:
        return { phase, outcome, t: 0, s, frame: motion.rest(), overlay: finalOverlay(phase) };
    }
  }

  function isMoving(now: number) {
    advance(now);
    if (reduced()) return false;
    if (phase === 'running' || phase === 'releasing' || phase === 'settling' || phase === 'stamping') return true;
    // Waiting holds still once its clamps have closed: no tick, no breath.
    return phase === 'waiting' && now - since < TIMING.clamp.inMs;
  }

  return {
    motion,
    get phase() {
      return phase;
    },
    get since() {
      return since;
    },
    get outcome() {
      return outcome;
    },
    get origin() {
      return origin;
    },
    send,
    advance,
    view,
    isMoving,
    isBusy: () => !TERMINAL.includes(phase),
  };
}
