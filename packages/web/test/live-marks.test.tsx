import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { StateMark } from '../src/components/jobs/JobsDrawer';
import { StepRhythm } from '../src/components/timeline/StepRhythm';
import type { JobState } from '../src/lib/jobs';
import type { Tick } from '../src/lib/rhythm';
import { readStyles } from './styles';

const styles = readStyles({ comments: false });
const all = Object.values(styles).join('\n');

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

/** The declarations of every rule whose selector names `selector`, joined. */
function rulesFor(sheet: string, selector: string): string {
  return [...sheet.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((m) => m[1].split(',').some((s) => s.trim() === selector)).map((m) => m[2]).join('\n');
}

describe('no live mark breathes', () => {
  it('leaves no breath in any sheet or source file', () => {
    expect(all).not.toMatch(/@keyframes\s+breathe\b/);
    expect(all).not.toMatch(/--breathe/);
    expect(all).not.toMatch(/animation[^;]*\bbreathe\b/);
    const src = path.join(import.meta.dirname, '../src');
    const files = (fs.readdirSync(src, { recursive: true }) as string[]).filter((f) => /\.(tsx?|css)$/.test(f));
    for (const f of files) expect(fs.readFileSync(path.join(src, f), 'utf8'), f).not.toMatch(/\bbreathe\b|--breathe|job-dot/);
  });

  it('moves the escapement hand and the stylus by transform alone, in steps', () => {
    const frames = keyframes();
    for (const name of ['job-escapement', 'rhythm-nib', 'rhythm-nib-cap']) {
      expect(frames.get(name), name).toBeDefined();
      expect(frames.get(name), name).toContain('transform');
      expect(frames.get(name), name).not.toContain('opacity');
    }
    expect(styles['jobs.css']).toMatch(/animation:\s*job-escapement 6s steps\(12, end\) infinite/);
    expect(styles['timeline/rail.css']).toMatch(/animation:\s*rhythm-nib 1\.8s steps\(4, end\) infinite/);
  });

  it('stills both under reduced motion, the hand at two o\'clock', () => {
    const reduced = (sheet: string) => [...sheet.matchAll(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{([\s\S]*?\}\s*)\}/g)].map((m) => m[1]).join('\n');
    const jobs = reduced(styles['jobs.css']);
    expect(rulesFor(jobs, '.job-escapement .job-hand')).toMatch(/animation:\s*none/);
    expect(rulesFor(jobs, '.job-escapement .job-hand')).toMatch(/transform:\s*rotate\(60deg\)/);
    expect(rulesFor(reduced(styles['timeline/rail.css']), '.rhythm .rt.is-live')).toMatch(/animation:\s*none/);
  });

  it('draws a running job in calm ink, the live tick at full strength', () => {
    expect(rulesFor(styles['jobs.css'], '.jobs-bar.is-running .job-mark')).toMatch(/color:\s*var\(--ink-2\)/);
    const live = rulesFor(styles['timeline/rail.css'], '.rhythm .rt.is-live');
    expect(live).toMatch(/fill:\s*color-mix\(in srgb, var\(--accent\) 76%, var\(--ink-2\)\)/);
    expect(live).toMatch(/opacity:\s*1/);
  });
});

describe('how a job stands', () => {
  const mark = (state: JobState) => renderToStaticMarkup(createElement(StateMark, { state }));

  it('is a 12 px sub-dial with a hand while it runs or stops', () => {
    for (const state of ['running', 'stopping'] as const) {
      const html = mark(state);
      expect(html).toMatch(/^<svg class="job-mark job-escapement is-live" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">/);
      expect(html).toContain('<circle class="job-stator" cx="6" cy="6" r="4.5"');
      expect(html).toContain('<g class="job-hand"><line x1="6" y1="6" x2="6" y2="2"></line><circle cx="6" cy="6" r="0.9"></circle></g>');
    }
  });

  it('is the empty ring for an earlier run, and the icons once a job has ended', () => {
    const previous = mark('previous');
    expect(previous).toContain('class="job-mark job-escapement is-previous"');
    expect(previous).toContain('r="4.25"');
    expect(previous).not.toContain('job-hand');
    for (const state of ['done', 'failed', 'stopped', 'ended'] as const) {
      const html = mark(state);
      expect(html, state).toMatch(/^<svg[^>]*class="[^"]*job-mark/);
      expect(html, state).toMatch(/width="12"/);
      expect(html, state).not.toContain('job-escapement');
    }
  });
});

describe('the rhythm of a run', () => {
  const ticks = (live: boolean): Tick[] => [
    { tone: 'look', failed: false, live: false },
    { tone: 'change', failed: false, live: false },
    { tone: 'run', failed: false, live },
  ];

  it('caps the step at work with a nib a pixel past its column each side', () => {
    const html = renderToStaticMarkup(createElement(StepRhythm, { ticks: ticks(true) }));
    expect(html).toContain('<g class="rt-stylus" style="--rt-h:8px">');
    expect(html).toContain('<rect class="rt is-run is-live" x="8" y="2" width="2" height="8" rx="0"></rect>');
    expect(html).toContain('<rect class="rt-nib" x="7" y="2" width="4" height="1"></rect>');
    expect(html.match(/rt-nib/g)).toHaveLength(1);
  });

  it('draws finished steps as plain ticks with no nib', () => {
    const html = renderToStaticMarkup(createElement(StepRhythm, { ticks: ticks(false) }));
    expect(html).not.toContain('rt-nib');
    expect(html).not.toContain('is-live');
    expect(html.match(/<rect /g)).toHaveLength(3);
  });
});
