import { failuresLeft, stepOutcome, toolKind, type ToolKind } from './steps';
import type { ToolResultPart } from './types';

/**
 * The rhythm of a run of steps, read off a folded line at a glance: one tick a step, in the order they ran, its height
 * and tone saying what sort of step it was (a change stands tallest, a command next, a look lowest), a step that
 * failed in the fault ink, and the one at work last. Words on the same line say what the ticks add up to.
 */
export type Tone = 'look' | 'change' | 'run' | 'media' | 'agent' | 'other';

export interface Tick {
  tone: Tone;
  failed?: boolean;
  live?: boolean;
}

const TONES: Partial<Record<ToolKind, Tone>> = {
  read: 'look',
  grep: 'look',
  glob: 'look',
  web: 'look',
  websearch: 'look',
  write: 'change',
  edit: 'change',
  patch: 'change',
  checkpoint: 'change',
  shell: 'run',
  job: 'run',
  check: 'run',
  shot: 'media',
  draw: 'media',
  mail: 'media',
  task: 'agent',
};

export const toneOf = (name: string): Tone => TONES[toolKind(name)] ?? 'other';

/** At most this many ticks: a longer run is read in even stretches, each tick the sort that stretch did most. */
export const MAX_TICKS = 32;

interface RhythmStep {
  id?: string;
  name: string;
  title?: string;
  input?: unknown;
  opaque?: boolean;
  forming?: string;
  live?: unknown;
  result?: ToolResultPart;
}

/**
 * A run's ticks. Only a failure left standing is marked: an edit that missed and then landed, a test run that failed
 * and passed when run again, is the work going as it does (failuresLeft), as the line's own note counts it.
 */
export function rhythm(steps: readonly RhythmStep[], max = MAX_TICKS): Tick[] {
  const standing = new Set(failuresLeft(steps));
  const ticks = steps.map((s): Tick => {
    const o = stepOutcome(s);
    return { tone: toneOf(s.name), ...(standing.has(s) && { failed: true }), ...((o === 'running' || o === 'forming') && { live: true }) };
  });
  if (ticks.length <= max) return ticks;
  const out: Tick[] = [];
  for (let b = 0; b < max; b++) {
    const part = ticks.slice(Math.floor((b * ticks.length) / max), Math.floor(((b + 1) * ticks.length) / max));
    const tally = new Map<Tone, number>();
    for (const t of part) tally.set(t.tone, (tally.get(t.tone) ?? 0) + 1);
    const tone = [...tally].sort((x, y) => y[1] - x[1])[0][0];
    out.push({ tone, ...(part.some((t) => t.failed) && { failed: true }), ...(part.some((t) => t.live) && { live: true }) });
  }
  return out;
}

/** Lines a run of steps added and took away, from the diffs its steps returned; null when it changed nothing. */
export function lineChanges(steps: readonly { result?: ToolResultPart }[]): { added: number; removed: number } | null {
  let added = 0;
  let removed = 0;
  let any = false;
  for (const s of steps) {
    const d = s.result?.display;
    if (d?.kind !== 'diff' || s.result?.isError) continue;
    for (const f of d.files) {
      if (f.binary) continue;
      any = true;
      added += f.added;
      removed += f.removed;
    }
  }
  return any ? { added, removed } : null;
}
