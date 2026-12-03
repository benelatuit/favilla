import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type ViteDevServer } from 'vite';
import { BrowserSession, findBrowser } from '../../core/src/tools/browser';
import * as brand from '@favilla/core/brand/mark';
import {
  BootScreen,
  FavillaMark,
  IGNITE,
  LaunchCurtain,
  LAUNCH_STRIKE_MS,
  MARK_IGNITE_MS,
  MARK_VIEW_BOX,
  PRISM_CELLS,
  PRISM_GRID,
  PRISM_ROWS,
  PRISM_TONE_PATHS,
  PRISM_TONES,
  claimLaunch,
  markMs,
  noteBootShown,
  resetLaunchIntroForTest,
} from '../src/components/LaunchIntro';
import { sessionHasFiles } from '../src/components/SimpleBar';
import { mediaFigure, renderMarkdown } from '../src/lib/markdown';
import type { ToolResultPart } from '../src/lib/types';
import { readStyles } from './styles';

const web = fileURLToPath(new URL('../', import.meta.url));
const source = (file: string) => fs.readFileSync(path.join(web, 'src', file), 'utf8');
const styles = readStyles({ comments: false });
const css = Object.values(styles).join('\n');

/** The declarations of every rule whose selector list is exactly `selector`, in the order the sheets have them. */
function rules(sheet: string, selector: string): string[] {
  const out: string[] = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  for (let m = re.exec(sheet); m; m = re.exec(sheet)) if (m[1].trim().replace(/\s+/g, ' ') === selector) out.push(m[2]);
  return out;
}
/** The body of the first `@media` block whose condition is `condition`. */
function media(sheet: string, condition: string): string {
  const at = sheet.indexOf(`@media ${condition}`);
  expect(at, condition).toBeGreaterThanOrEqual(0);
  let depth = 0;
  const open = sheet.indexOf('{', at);
  for (let i = open; i < sheet.length; i++) {
    if (sheet[i] === '{') depth++;
    else if (sheet[i] === '}' && --depth === 0) return sheet.slice(open + 1, i);
  }
  return '';
}
const attrs = (tag: string) => (html: string) =>
  [...html.matchAll(new RegExp(`<${tag} ([^>]*?)\\/?>`, 'g'))].map((m) => Object.fromEntries([...m[1].matchAll(/([\w-]+)="([^"]*)"/g)].map((a) => [a[1], a[2]])));
const paths = attrs('path');

/** The cells a path draws, as `c,r`: the brand's paths are one unit square per cell, `M<c> <r>h1v1h-1z`. */
function cellsOf(d: string): string[] {
  const squares = d.match(/M[^M]+/g) ?? [];
  for (const s of squares) expect(s).toMatch(/^M\d+ \d+h1v1h-1z$/);
  return squares.map((s) => s.match(/^M(\d+) (\d+)/)!.slice(1).join(','));
}
const cellKeys = (cells: readonly { c: number; r: number }[]) => cells.map((x) => `${x.c},${x.r}`).sort();
/** The `<g>` groups of an igniting mark: their class, their delay, their length and the cells they draw. */
const groups = (html: string) =>
  [...html.matchAll(/<g class="(fm-[\w-]+)" style="animation-delay:(-?\d+)ms;animation-duration:(\d+)ms">(.*?)<\/g>/g)].map((m) => ({
    name: m[1],
    delay: Number(m[2]),
    ms: Number(m[3]),
    cells: paths(m[4]).flatMap((p) => cellsOf(p.d)).sort(),
  }));
/** The parts in the order the brand's beats light them, and when each starts in the window's time. */
const ROLES = ['core', 'inner', 'outer', 'spark', 'mote'] as const;
const BEATS = { core: IGNITE.spark, inner: IGNITE.inner, outer: IGNITE.outer, spark: IGNITE.leap, mote: IGNITE.mote };
const IGNITE_STARTS = ROLES.map((role) => markMs(BEATS[role]));
const STILL_SVG = /^<svg class="favilla-mark titlebar-mark" viewBox="-1 -1 19 19" width="16" height="16" aria-hidden="true" focusable="false">/;

/** A window to listen on: the page's events and its reduced-motion setting. */
function stubWindow(reduce = false) {
  const target = new EventTarget() as EventTarget & { matchMedia: (q: string) => { matches: boolean } };
  target.matchMedia = (q: string) => ({ matches: reduce && q === '(prefers-reduced-motion: reduce)' });
  vi.stubGlobal('window', target);
  return target;
}

describe('the Favilla mark', () => {
  const tone = (c: number, r: number) => PRISM_ROWS[r][c];

  it('is the brand’s own mark, passed on unchanged, with no copy of it in the window’s source', () => {
    // The very objects @favilla/core/brand/mark holds, not equal copies.
    expect(PRISM_ROWS).toBe(brand.PRISM_ROWS);
    expect(PRISM_CELLS).toBe(brand.PRISM_CELLS);
    expect(PRISM_TONES).toBe(brand.PRISM_TONES);
    expect(PRISM_TONE_PATHS).toBe(brand.PRISM_TONE_PATHS);
    expect(IGNITE).toBe(brand.IGNITE);
    expect(PRISM_GRID).toBe(17);
    const intro = source('components/LaunchIntro.tsx');
    expect(intro).toMatch(/from '@favilla\/core\/brand\/mark'/);
    // No row of the grid, no classifier, no cell list and no path builder written out again.
    expect(intro).not.toMatch(/'[.+o#]{17}'/);
    expect(intro).not.toMatch(/\bclassifyCell\b|\bpartOf\b|\btonePath\b|const PRISM_(?:ROWS|CELLS|TONES|TONE_PATHS)\b|const IGNITE\b/);
    expect(intro).not.toMatch(/h1v1h-1z/);
  });

  it('is the 17 × 17 Star-Leap: the same under a quarter turn but for the spark, with an empty + heart it leapt from', () => {
    expect(PRISM_ROWS).toHaveLength(17);
    for (const row of PRISM_ROWS) expect(row).toMatch(/^[.+o#]{17}$/);
    const leapt = new Set(cellKeys(PRISM_CELLS.filter((x) => x.role === 'spark' || x.role === 'mote')));
    const star = (c: number, r: number) => (leapt.has(`${c},${r}`) ? '.' : tone(c, r));
    for (let r = 0; r < 17; r++)
      for (let c = 0; c < 17; c++) {
        const t = star(c, r);
        expect([star(16 - r, c), star(16 - c, r), star(c, 16 - r), star(r, c)], `${c},${r}`).toEqual([t, t, t, t]);
      }
    // The spark is a + of five; moved five cells left and five down it fills the empty heart exactly.
    const spark = PRISM_CELLS.filter((x) => x.role === 'spark');
    expect(cellKeys(spark)).toEqual(['12,3', '13,2', '13,3', '13,4', '14,3']);
    expect(spark.map(({ c, r }) => tone(c - 5, r + 5)).join('')).toBe('.....');
    expect(cellKeys(PRISM_CELLS.filter((x) => x.role === 'mote'))).toEqual(['15,1']);
    expect(PRISM_CELLS).toHaveLength(PRISM_ROWS.join('').replace(/\./g, '').length);
  });

  it('draws bare, the brand’s three paths in the ink it stands in, in its order, one cell clear of the box', () => {
    const html = renderToStaticMarkup(<FavillaMark size={16} className="titlebar-mark" />);
    expect(html).toMatch(STILL_SVG);
    expect(MARK_VIEW_BOX).toBe('-1 -1 19 19');
    // No tile, frame or group behind or around it: three paths and nothing else.
    expect(html).not.toMatch(/<rect|<g|<image|ember-mark|animation/);
    const all = paths(html);
    expect(all.map((p) => p.d)).toEqual(PRISM_TONES.map(({ tone }) => PRISM_TONE_PATHS[tone]));
    // Each tone at the brand's strength of currentColor, and no colour of its own.
    expect(all.map((p) => [p.fill, p['fill-opacity']])).toEqual(
      PRISM_TONES.map(({ opacity }) => ['currentColor', opacity < 1 ? String(opacity) : undefined]),
    );
    expect(html).not.toMatch(/#[0-9a-f]{3,8}\b|rgb|hsl|oklch|color-mix/i);
    for (const [i, p] of all.entries()) expect(cellsOf(p.d).sort()).toEqual(cellKeys(PRISM_CELLS.filter((x) => x.tone === PRISM_TONES[i].tone)));
    // `showGrid` from the earlier mark's callers draws nothing more.
    expect(renderToStaticMarkup(<FavillaMark size={36} showGrid />)).toBe(renderToStaticMarkup(<FavillaMark size={36} />));
  });

  it('ignites part by part on the brand’s beats, in the strike’s time, carried on from where it was, and lit after', () => {
    const html = renderToStaticMarkup(<FavillaMark size="100%" ignite={40} />);
    expect(html).toContain('class="favilla-mark is-igniting"');
    expect(html).toContain('viewBox="-1 -1 19 19"');
    expect(html).not.toMatch(/<rect|<image/);
    const parts = groups(html);
    expect(parts.map((g) => g.name)).toEqual(ROLES.map((role) => `fm-${role}`));
    // Every cell's part starts on its own beat from the brand.
    for (const cell of PRISM_CELLS) expect(cell.at, `${cell.c},${cell.r}`).toBe(BEATS[cell.role]);
    expect(parts.map((g) => g.delay)).toEqual(IGNITE_STARTS.map((ms) => ms - 40));
    // The brand's beats keep their order and spacing, played in the strike's time: lit as the sheet lifts.
    expect(MARK_IGNITE_MS).toBe(230);
    expect(LAUNCH_STRIKE_MS).toBe(MARK_IGNITE_MS);
    expect(markMs(IGNITE.done)).toBe(MARK_IGNITE_MS);
    expect(IGNITE_STARTS).toEqual([27, 64, 103, 142, 169]);
    // Each part plays to the next beat; the spark's leap and the mote run on to the end.
    expect(parts.map((g) => g.ms)).toEqual([37, 39, 39, 88, 61]);
    expect(parts.map((g, i) => IGNITE_STARTS[i] + g.ms)).toEqual([64, 103, 142, 230, 230]);
    // The groups draw every cell once, with the brand's own squares: none missing, none twice.
    const drawn = parts.flatMap((g) => g.cells);
    expect(new Set(drawn).size).toBe(drawn.length);
    expect(drawn.sort()).toEqual(cellKeys(PRISM_CELLS));
    expect(parts.map((g) => g.cells)).toEqual(ROLES.map((role) => cellKeys(PRISM_CELLS.filter((x) => x.role === role))));
    // Each group's paths are cut from the brand's own path for their tone, square for square.
    const toneOf = new Map(PRISM_TONES.map(({ tone, opacity }) => [opacity < 1 ? String(opacity) : undefined, tone]));
    for (const p of paths(html)) {
      const own = new Set(PRISM_TONE_PATHS[toneOf.get(p['fill-opacity'])!].match(/M[^M]+/g));
      for (const s of p.d.match(/M[^M]+/g)!) expect(own.has(s)).toBe(true);
    }
    // Past the ignition, and without one, it is drawn lit.
    for (const lit of [renderToStaticMarkup(<FavillaMark size={16} className="titlebar-mark" ignite={MARK_IGNITE_MS} />), renderToStaticMarkup(<FavillaMark size={16} className="titlebar-mark" />)]) {
      expect(lit).toMatch(STILL_SVG);
      expect(lit).not.toMatch(/animation|is-igniting|<g/);
    }
  });

  it('steps, plays once, moves only transform and opacity, and stands still with motion reduced', () => {
    const shell = styles['shell.css'];
    const plays = (part: string, name: string, steps: number) => {
      const rule = shell.match(new RegExp(`([^{}]*\\.favilla-mark\\.is-igniting \\.${part}\\b[^{}]*)\\{([^{}]*)\\}`))!;
      expect(rule, part).not.toBeNull();
      expect(rule[2]).toMatch(new RegExp(`animation-name: ${name};\\s*animation-timing-function: steps\\(${steps}, end\\);\\s*animation-fill-mode: both;`));
      // The length and the start are the mark's own, from the brand's beats: none written in the sheet.
      expect(rule[2]).not.toMatch(/\d+m?s\b/);
    };
    plays('fm-spark', 'fm-leap', 5);
    plays('fm-core', 'fm-snap', 2);
    plays('fm-mote', 'fm-snap', 2);
    plays('fm-inner', 'fm-snap', 3);
    plays('fm-outer', 'fm-snap', 3);
    const frames = [...shell.matchAll(/@keyframes (fm-[\w-]+)\s*\{([\s\S]*?\})\s*\}/g)];
    expect(frames.map((f) => f[1]).sort()).toEqual(['fm-leap', 'fm-snap']);
    for (const f of frames) for (const prop of f[2].matchAll(/([\w-]+)\s*:/g)) expect(['opacity', 'transform']).toContain(prop[1]);
    const from = (name: string) => frames.find((f) => f[1] === name)![2];
    // The leap starts in the heart, five cells left and five down, and steps one cell at a time to its place.
    expect(from('fm-leap')).toMatch(/from \{\s*opacity: 1;\s*transform: translate\(-5px, 5px\);\s*\}\s*to \{\s*opacity: 1;\s*transform: translate\(0, 0\);\s*\}/);
    expect(from('fm-snap')).toMatch(/from \{\s*opacity: 0;\s*\}/);
    expect(from('fm-snap')).not.toMatch(/transform/);
    expect(media(shell, '(prefers-reduced-motion: reduce)') + shell).toMatch(/\.favilla-mark\.is-igniting \*\s*\{\s*animation: none/);
    // No breathing, no endless pulse, no glow, no keycap bevel, no colour of its own anywhere.
    expect(css).not.toMatch(/@keyframes breathe/);
    const own = shell.match(/\.(?:fm-|favilla-mark|launch-mark)[^{]*\{[^}]*\}/g)!.join('') + frames.map((f) => f[2]).join('');
    expect(own).not.toMatch(/infinite|alternate|inset 0 -|transition|filter|drop-shadow|box-shadow|gradient|blur|border|background|#[0-9a-f]{3,8}\b/i);
  });

  it('stands in the title bar, the simple bar, the pairing gate and the welcome, drawn, with no picture', () => {
    expect(source('components/TitleBar.tsx')).toMatch(/<FavillaMark size=\{16\} className="titlebar-mark" \/>/);
    expect(source('components/SimpleBar.tsx')).toMatch(/<FavillaMark size=\{17\} className="simple-mark" \/>/);
    expect(source('components/RemoteGate.tsx').match(/<FavillaMark size=\{36\} showGrid className="remote-gate-mark" \/>/g)?.length).toBeGreaterThanOrEqual(1);
    expect(source('components/Welcome.tsx')).toMatch(/<FavillaMark size=\{36\} showGrid className="welcome-mark" \/>/);
    for (const file of ['components/TitleBar.tsx', 'components/SimpleBar.tsx', 'components/RemoteGate.tsx', 'components/Welcome.tsx']) {
      expect(source(file)).not.toMatch(/icon-small\.png|ember-mark/);
    }
  });
});

describe('the launch’s mark', () => {
  beforeEach(() => {
    resetLaunchIntroForTest();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  });
  afterEach(() => {
    resetLaunchIntroForTest();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const LAUNCH_SVG = '<svg class="favilla-mark is-igniting launch-mark" viewBox="-1 -1 19 19" width="64" height="64" aria-hidden="true" focusable="false">';

  it('stands bare on the boot screen’s paper, igniting from its start, with no dark tile', () => {
    const html = renderToStaticMarkup(<BootScreen />);
    expect(html.startsWith(`<div class="boot" aria-busy="true"><div class="boot-stack">${LAUNCH_SVG}`)).toBe(true);
    expect(html).not.toMatch(/ember-mark|<span|<img|<rect/);
    expect(groups(html).map((g) => g.delay)).toEqual(IGNITE_STARTS);
    const shell = styles['shell.css'];
    expect(rules(shell, '.boot').join('')).toContain('background: var(--paper)');
    // The mark has no ground of its own: no fill, frame, corner or shadow, in its own rules or a phone's.
    const own = rules(shell, '.launch-mark').join('');
    expect(own).toContain('color: var(--ink)');
    expect(own).not.toMatch(/background|border|box-shadow|outline|padding|filter/);
    expect(shell).toMatch(/@media \(max-width: 640px\) \{\s*\.launch-mark \{\s*width: 52px;\s*height: 52px;\s*\}\s*\}/);
    expect(shell).not.toMatch(/\.ember-mark\s*>\s*\.favilla-mark|\.boot[^{]*\.ember-mark|\.launch-veil[^{]*\.ember-mark/);
  });

  it('carries the boot screen’s ignition on under the sheet, and draws it lit once it is done', () => {
    stubWindow();
    noteBootShown();
    vi.advanceTimersByTime(100);
    claimLaunch();
    const html = renderToStaticMarkup(<LaunchCurtain />);
    expect(html.startsWith(`<div class="launch-veil" aria-hidden="true">${LAUNCH_SVG}`)).toBe(true);
    expect(html).not.toMatch(/ember-mark|<span/);
    expect(groups(html).map((g) => g.delay)).toEqual(IGNITE_STARTS.map((ms) => ms - 100));
    expect(rules(styles['shell.css'], '.launch-veil').join('')).toContain('background: var(--paper)');

    resetLaunchIntroForTest();
    noteBootShown();
    vi.advanceTimersByTime(300);
    claimLaunch();
    const lit = renderToStaticMarkup(<LaunchCurtain />);
    expect(lit.startsWith('<div class="launch-veil is-lifting" aria-hidden="true"><svg class="favilla-mark launch-mark" viewBox="-1 -1 19 19" width="64" height="64"')).toBe(true);
    expect(lit).not.toMatch(/animation|is-igniting|ember-mark/);
  });

  it('plays no sheet and no ignition with motion reduced', () => {
    stubWindow(true);
    noteBootShown();
    expect(claimLaunch()).toBeNull();
    expect(renderToStaticMarkup(<LaunchCurtain />)).toBe('');
    expect(media(styles['shell.css'], '(prefers-reduced-motion: reduce)') + styles['shell.css']).toMatch(/\.favilla-mark\.is-igniting \*\s*\{\s*animation: none/);
  });
});

describe('figures in answers', () => {
  it('sets pictures on a plate of the theme, in a row of two that stacks on a narrow page', () => {
    const turns = styles['timeline/turns.css'];
    const plate = rules(turns, '.md-figure').join('');
    expect(plate).toMatch(/padding: 8px/);
    expect(plate).toMatch(/border-radius: var\(--r-md\)/);
    expect(plate).toMatch(/background: var\(--sheet-2\)/);
    expect(plate).toMatch(/box-shadow: inset 0 0 0 1px var\(--rule\)/);
    expect(rules(turns, '.md .md-figure img').join('')).toMatch(/max-height: min\(440px, 58vh\)/);
    expect(rules(turns, '.md .md-figure img').join('')).not.toMatch(/pixelated/);
    expect(turns).toMatch(/\.md \.md-figure:is\(\.is-small, \.is-pixel\) img\s*\{\s*image-rendering: pixelated/);
    const words = rules(turns, '.md-figure figcaption, .md-caption').join('');
    expect(words).toMatch(/font-size: var\(--fs-xs\)/);
    expect(words).toMatch(/color: var\(--ink-3\)/);
    expect(rules(turns, '.md-figures.is-row').join('')).toMatch(/grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/);
    expect(media(turns, '(max-width: 519px)')).toMatch(/\.md-figures\.is-row\s*\{\s*grid-template-columns: minmax\(0, 1fr\)/);
  });

  it('marks pixel art and sprite sheets to stay hard-edged, and nothing else', () => {
    expect(renderMarkdown('![The hero, pixel-art](out/hero.png)', 's1')).toMatch(/class="md-figure[^"]*is-pixel/);
    expect(renderMarkdown('![Walk cycle spritesheet](out/walk.png)', 's1')).toMatch(/is-pixel/);
    expect(renderMarkdown('![A photo](out/photo.png "sprite sheet")', 's1')).toMatch(/is-pixel/);
    expect(renderMarkdown('![A photo of a pixelated screen](out/photo.png)', 's1')).not.toMatch(/is-pixel/);
  });

  it('keeps a local picture openable in the file viewer, and a pasted one for the lightbox', () => {
    const local = renderMarkdown('![shot](out/shot.png)', 's1');
    expect(local).toMatch(/<img [^>]*data-local="out\/shot.png"/);
    expect(local).toMatch(/data-session="s1"/);
    expect(renderMarkdown('![shot](pic:3f9a2c1b7d4e)', 's1')).not.toMatch(/data-local/);
    expect(renderMarkdown('![a](https://example.com/a.png)', 's1')).not.toMatch(/data-local/);
    // A picture inside a link stays the link's.
    expect(renderMarkdown('[![shot](out/shot.png)](https://example.com)', 's1')).not.toMatch(/<img [^>]*data-local/);
  });

  it('plays a local video or sound written as a picture in place, never through /api/image', () => {
    const video = renderMarkdown('![The intro](out/intro.mp4)', 's1');
    expect(video).toMatch(/^<div class=\"md-figures\"><figure class="md-figure is-media is-video"><video controls playsinline preload="metadata" src="\/api\/media\?path=out%2Fintro\.mp4&amp;session=s1" data-local="out\/intro\.mp4" data-session="s1" data-kind="video"><\/video><figcaption>The intro<\/figcaption><\/figure>/);
    const sound = renderMarkdown('![Chime](out/chime.wav)', 's1');
    expect(sound).toMatch(/<figure class="md-figure is-media is-audio"><audio controls preload="metadata" src="\/api\/media\?path=out%2Fchime\.wav/);
    for (const html of [video, sound]) expect(html).not.toMatch(/\/api\/image/);
    // Inside a line of text it is a link to the file, which opens the media view.
    const inline = renderMarkdown('See ![the intro](out/intro.mp4) here.', 's1');
    expect(inline).toMatch(/<a href="#" data-local="out\/intro\.mp4" data-session="s1" data-kind="video">the intro<\/a>/);
    expect(inline).not.toMatch(/<video|<img/);
  });

  it('on a phone makes it a figure to tap, which asks the computer for nothing until tapped', () => {
    const phone = mediaFigure('out/intro.mp4', 'video', 'The intro', 's1', true);
    expect(phone).toBe('<figure class="md-figure is-media is-video"><a href="#" class="md-media-open" data-local="out/intro.mp4" data-session="s1" data-kind="video">intro.mp4</a><figcaption>The intro</figcaption></figure>');
    expect(phone).not.toMatch(/\/api\/|<video|<img/);
    expect(mediaFigure('out/chime.wav', 'audio', '', undefined, true)).not.toMatch(/\/api\/|<audio|figcaption/);
  });
});

describe('the phone', () => {
  const diff = (isError = false): ToolResultPart =>
    ({ type: 'tool_result', callId: 'c', name: 'write', content: '', isError, display: { kind: 'diff', files: [{ path: 'a.txt', op: 'add', added: 1, removed: 0, patch: '' }] } }) as ToolResultPart;
  const state = (results: ToolResultPart[], docs: { owner: string | null }[] = []) =>
    ({ session: {} as never, activeId: 'A', results: new Map(results.map((r, i) => [String(i), r])), ui: { docs: docs as never } }) as Parameters<typeof sessionHasFiles>[0];

  it('offers the files button once the session changed a file or has one open', () => {
    expect(sessionHasFiles(state([]))).toBe(false);
    expect(sessionHasFiles(state([diff()]))).toBe(true);
    expect(sessionHasFiles(state([diff(true)]))).toBe(false);
    expect(sessionHasFiles(state([], [{ owner: 'A' }]))).toBe(true);
    expect(sessionHasFiles(state([], [{ owner: 'B' }]))).toBe(false);
    expect(sessionHasFiles({ ...state([diff()]), session: null })).toBe(false);
  });

  it('fits the media controls in 390 px with targets a finger can hit', () => {
    const shell = styles['shell.css'];
    const phone = media(shell, '(max-width: 640px), (pointer: coarse)');
    expect(phone).toMatch(/\.media-controls \.icon-btn\.is-small\s*\{[^}]*width: 36px;[^}]*height: 36px/);
    expect(phone).toMatch(/\.media-seek\s*\{[^}]*height: 32px/);
    expect(source('components/MediaView.tsx')).toMatch(/<video [^>]*playsInline/);
  });

  it('plays from bytes on a phone, at most what the computer sends it', () => {
    const view = source('components/MediaView.tsx');
    expect(view).toMatch(/remoteMode \? <PhonePlayer /);
    expect(view).toMatch(/URL\.revokeObjectURL\(made\)/);
    expect(view).toMatch(/stat\.kind === 'video' \|\| stat\.kind === 'audio'\) && stat\.size > PHONE_LIMIT/);
  });
});

describe('a quieter window', () => {
  it('docks toasts at the bottom right, across the bottom over the phone composer', () => {
    const controls = styles['controls.css'];
    const dock = rules(controls, '.toasts').join('');
    for (const d of ['bottom: 20px', 'right: 20px', 'left: auto', 'transform: none']) expect(dock).toContain(d);
    const phone = media(controls, '(max-width: 640px)');
    expect(phone).toMatch(/\.toasts\s*\{[^}]*bottom: 76px;[^}]*left: 12px;[^}]*right: 12px/);
  });

  it('keeps answer actions out of sight until the answer is hovered or focused', () => {
    const turns = styles['timeline/turns.css'];
    expect(rules(turns, '.answer-actions').join('')).toMatch(/opacity: 0/);
    expect(turns).toMatch(/\.answer:hover \.answer-actions,\s*\.answer-actions:focus-within\s*\{\s*opacity: 1/);
  });

  it('leaves a disabled button readable on Lampblack', () => {
    const disabled = rules(styles['controls.css'], '.btn:disabled').join('');
    expect(disabled).toMatch(/color: var\(--ink-3\)/);
    expect(disabled).toMatch(/opacity: 0\.75/);
    const theme = fs.readFileSync(path.join(web, 'src/themes/lampblack.css'), 'utf8');
    const token = (name: string) => /#([0-9a-f]{6})/i.exec(new RegExp(`--${name}:\\s*(#[0-9a-f]{6})`, 'i').exec(theme)![1])![1].match(/../g)!.map((h) => parseInt(h, 16));
    const lum = (rgb: number[]) => {
      const [r, g, b] = rgb.map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const ground = token('sheet');
    const ink = token('ink-3').map((v, i) => v * 0.75 + ground[i] * 0.25);
    const ratio = (lum(ink) + 0.05) / (lum(ground) + 0.05);
    expect(ratio).toBeGreaterThanOrEqual(3.2);
  });

  it('keeps settings labels in Chinese on one line', () => {
    const settings = styles['settings.css'];
    expect(settings).toMatch(/\.set-group-head h3\s*\{[^}]*white-space: nowrap/);
    expect(rules(settings, '.field > .field-label > :first-child').join('')).toMatch(/flex-shrink: 0;[^}]*white-space: nowrap/);
    expect(settings).toMatch(/\.set-name\s*\{[^}]*word-break: keep-all/);
  });
});

const executable = findBrowser();

describe.runIf(!!executable)('in the window', () => {
  let home: string;
  let vite: ViteDevServer;
  let browser: BrowserSession;
  let base: string;
  let n = 0;
  const js = <T,>(code: string) => browser.evaluate<T>(code);
  const send = (method: string, params: object = {}) => (browser as unknown as { send: (m: string, p: object) => Promise<unknown> }).send(method, params);
  const wait = (code: string, timeout = 6000) => vi.waitFor(async () => expect(await js(code), code).toBeTruthy(), { timeout, interval: 20 });
  type Box = { left: number; top: number; right: number; bottom: number; width: number; height: number };
  const box = (selector: string) => js<Box | null>(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return null; const r = e.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; })()`);
  const click = (selector: string) => js(`document.querySelector(${JSON.stringify(selector)}).click()`);

  const app = async (width: number, height: number, layout: 'simple' | 'full', query = '') => {
    await browser.viewport(width, height, width >= 860);
    await browser.open(`${base}/app?layout=${layout}&test=${++n}${query}`);
    await wait('!!window.fixture && !!document.querySelector(".app") && !document.querySelector(".launch-veil")', 15_000);
  };

  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-v58-'));
    // A small PNG for the pictures the page reads from disk.
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFTEMLQkAp1k/wXmIOS4AAAAASUVORK5CYII=', 'base64');
    vite = await createServer({
      root: web,
      configFile: false,
      cacheDir: path.join(home, 'vite'),
      oxc: { jsx: { runtime: 'automatic' } },
      server: { host: '127.0.0.1', port: 0, hmr: false },
      plugins: [
        {
          name: 'test pages',
          configureServer(server) {
            server.middlewares.use((req, res, next) => {
              const url = new URL(req.url ?? '/', 'http://x');
              const page = (head: string, script: string) => {
                res.setHeader('Content-Type', 'text/html');
                res.end(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width, initial-scale=1">${head}<div id="root"></div><script type="module" src="${script}"></script>`);
              };
              if (url.pathname === '/api/image') {
                res.setHeader('Content-Type', 'image/png');
                return res.end(png);
              }
              if (url.pathname === '/app') {
                const layout = url.searchParams.get('layout') ?? 'simple';
                return page(`<script>localStorage.clear(); localStorage.setItem("favilla.narrow-layout", ${JSON.stringify(layout)}); localStorage.setItem("favilla.session", '"A"'); localStorage.setItem("favilla.layout", '{"sidebar":false,"panel":false}')</script>`, '/test/v58.fixture.ts');
              }
              if (url.pathname === '/phone') return page('<meta name="favilla-remote" content="1">', '/test/v58-phone.fixture.ts');
              next();
            });
          },
        },
      ],
    });
    await vite.listen();
    base = `http://127.0.0.1:${(vite.httpServer!.address() as AddressInfo).port}`;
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

  it('on a phone: the mark, a files button that opens the panel, and figures that fit', { timeout: 60_000 }, async () => {
    await app(390, 844, 'simple');
    await wait('!!document.querySelector(".app.is-simple .md video")');

    const button = await box('.simple-bar .simple-files');
    expect(button, 'files button').not.toBeNull();
    expect(Math.min(button!.width, button!.height)).toBeGreaterThanOrEqual(32);
    // The bar's controls neither overlap nor leave the bar.
    const bar = await js<Box[]>(`[...document.querySelectorAll('.simple-bar button, .simple-bar .simple-mark')].map((e) => e.getBoundingClientRect()).filter((r) => r.width).map((r) => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }))`);
    for (const [i, a] of bar.entries()) {
      expect(a.right).toBeLessThanOrEqual(390.5);
      for (const b of bar.slice(i + 1)) expect(a.right <= b.left + 0.5 || b.right <= a.left + 0.5 || a.bottom <= b.top + 0.5 || b.bottom <= a.top + 0.5).toBe(true);
    }

    await click('.simple-bar .simple-files');
    await wait('!!document.querySelector(".app.has-panel .workpanel") && document.querySelector(".simple-files").getAttribute("aria-pressed") === "true"');
    await wait('(() => { const r = document.querySelector(".workpanel").getBoundingClientRect(); return r.left >= -0.5 && r.right <= innerWidth + 0.5 && r.width > 200; })()');
    await click('.drawer-scrim');
    await wait('!document.querySelector(".app.has-panel")');

    // The row of two stacks, the plates fit, and nothing scrolls sideways.
    const row = await js<number[]>(`[...document.querySelector('.md .md-figures.is-row').children].map((f) => Math.round(f.getBoundingClientRect().top))`);
    expect(row).toHaveLength(2);
    expect(row[1]).toBeGreaterThan(row[0]);
    expect(await js('document.documentElement.scrollWidth <= innerWidth && document.querySelector(".timeline, .main").scrollWidth <= innerWidth')).toBe(true);
    const video = await js<{ controls: boolean; inline: boolean; preload: string; src: string }>(`(() => { const v = document.querySelector('.md figure.is-video video'); return { controls: v.controls, inline: v.playsInline, preload: v.preload, src: v.getAttribute('src') }; })()`);
    expect(video).toEqual({ controls: true, inline: true, preload: 'metadata', src: '/api/media?path=out%2Fintro.mp4&session=A' });
    expect(await js('!!document.querySelector(".md figure.is-audio audio[controls]")')).toBe(true);
    expect(await js('[...document.querySelectorAll(".md img")].some((i) => /\\.(mp4|wav)/.test(i.getAttribute("src")))')).toBe(false);
    expect(await js('fixture.asked.some((a) => a.path.startsWith("/image") && /mp4|wav/.test(a.path))')).toBe(false);
    expect(await js('getComputedStyle(document.querySelector(".md .md-figure.is-pixel img")).imageRendering')).toBe('pixelated');

    // A pasted picture opens the lightbox; Escape and the backdrop close it.
    await click('.md .md-figures.is-row img');
    await wait('!!document.querySelector(".viewer[role=dialog]")');
    expect(await js('document.querySelector(".viewer-count")?.textContent?.replace(/\\s/g, "")')).toMatch(/^1\/2$/);
    await js('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))');
    await wait('!document.querySelector(".viewer")');
    await click('.md .md-figure.is-pixel img');
    await wait('!!document.querySelector(".viewer[role=dialog] .viewer-stage")');
    await js(`(() => { const s = document.querySelector('.viewer-stage'); const r = s.getBoundingClientRect(); const o = { bubbles: true, clientX: r.left + 4, clientY: r.bottom - 4 }; s.dispatchEvent(new MouseEvent('click', o)); })()`);
    await wait('!document.querySelector(".viewer")');

    // A picture on disk opens in the file viewer.
    await click('.md img[data-local="out/shot.png"]');
    await wait('fixture.getState().ui.docs.some((d) => d.kind === "media" && d.path === "out/shot.png")');
    expect(await js('!!document.querySelector(".viewer")')).toBe(false);

    // A session that changed nothing has no files button.
    await js('fixture.setUi({ panel: false, docs: [] }); fixture.actions.open("B")');
    await wait('fixture.getState().activeId === "B" && !!document.querySelector(".simple-bar")');
    expect(await js('!!document.querySelector(".simple-bar .simple-files")')).toBe(false);

    // At home the bar carries the mark, drawn, with no picture file behind it.
    await click('.simple-bar .simple-back');
    await wait('!!document.querySelector(".simple-bar .simple-mark")');
    expect(await js('document.querySelector(".simple-bar .simple-mark").tagName')).toBe('svg');
    expect(await js('document.querySelectorAll(".simple-bar img").length')).toBe(0);
  });

  it('docks a toast above the phone composer and in the corner on the computer', { timeout: 60_000 }, async () => {
    await app(390, 844, 'simple');
    await js('fixture.toast("Saved")');
    await wait('!!document.querySelector(".toasts .toast") && document.querySelector(".toasts .toast").getAnimations().length === 0');
    const phone = (await box('.toasts .toast'))!;
    expect(phone.left).toBeCloseTo(12, 0);
    expect(phone.right).toBeCloseTo(390 - 12, 0);
    expect(phone.bottom).toBeCloseTo(844 - 76, 0);

    await app(1280, 800, 'full');
    await js('fixture.setUi({ settings: "appearance" })');
    await wait('!!document.querySelector(".sheet")');
    await js('fixture.toast("Saved")');
    await wait('!!document.querySelector(".toasts .toast") && document.querySelector(".toasts .toast").getAnimations().length === 0');
    const desk = (await box('.toasts .toast'))!;
    expect(desk.right).toBeCloseTo(1280 - 20, 0);
    expect(desk.bottom).toBeCloseTo(800 - 20, 0);
    const close = await box('.sheet-close');
    if (close) expect(desk.top >= close.bottom || desk.left >= close.right || desk.right <= close.left).toBe(true);
  });

  it('on a phone plays a sound and a video from their bytes, lets them go, and refuses one too large to send', { timeout: 60_000 }, async () => {
    await browser.viewport(390, 844, false);
    await browser.open(`${base}/phone?path=out/cue.wav&test=${++n}`);
    await wait('!!window.fixture && window.fixture.remoteMode === true', 15_000);
    await wait('(document.querySelector(".media-view audio")?.src ?? "").startsWith("blob:")');
    expect(await js('fixture.made.map((m) => m.type)')).toEqual(['audio/wav']);
    expect(await js('fixture.asked.filter((p) => !p.includes("stat")).every((p) => p.startsWith("/media?path=%2Fproject%2Fout%2Fcue.wav"))')).toBe(true);
    await wait('[...document.querySelectorAll(".media-view .media-controls button")].some((b) => !b.disabled)');
    expect(await js('document.documentElement.scrollWidth <= innerWidth')).toBe(true);
    const targets = await js<number[]>('[...document.querySelectorAll(".media-view .media-controls button")].map((b) => Math.min(b.getBoundingClientRect().width, b.getBoundingClientRect().height))');
    expect(targets.length).toBeGreaterThan(0);
    for (const t of targets) expect(t).toBeGreaterThanOrEqual(32);
    const controls = (await box('.media-view .media-controls'))!;
    expect(controls.right).toBeLessThanOrEqual(390.5);
    const made = await js<string>('fixture.made[0].url');
    await js('fixture.hide()');
    await wait(`fixture.revoked.includes(${JSON.stringify(made)})`);

    await browser.open(`${base}/phone?path=out/clip.mp4&test=${++n}`);
    await wait('fixture.videos.some((v) => v.src.startsWith("blob:"))', 15_000);
    expect(await js('fixture.videos.filter((v) => v.src.startsWith("blob:")).every((v) => v.inline)')).toBe(true);
    expect(await js('fixture.made.map((m) => m.type)')).toEqual(['video/mp4']);

    await browser.open(`${base}/phone?path=out/huge.mp4&test=${++n}`);
    await wait('!!document.querySelector(\'.media-state[data-problem="big"]\')', 15_000);
    expect(await js('fixture.asked.every((p) => p.includes("stat"))')).toBe(true);
    expect(await js('fixture.made.length')).toBe(0);
  });
});
