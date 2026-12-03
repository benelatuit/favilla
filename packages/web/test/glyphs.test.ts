import fs from 'node:fs';
import path from 'node:path';
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { GLYPHS, LINE, glyphMarkup, type Glyph, type GlyphName } from '../src/components/glyphs';
import * as icons from '../src/components/icons';

const names = Object.keys(GLYPHS) as GlyphName[];
const glyph = (name: GlyphName): Glyph => GLYPHS[name];

/** Points that bound a path in absolute M, L, C, A and Z: its ends, its cubics' handles and points along its arcs. */
function bound(d: string): [number, number][] {
  const out: [number, number][] = [];
  let x = 0;
  let y = 0;
  let start: [number, number] = [0, 0];
  const size: Record<string, number> = { M: 2, L: 2, H: 1, V: 1, C: 6, A: 7 };
  for (const [, cmd, args] of d.matchAll(/([MLHVCAZ])([^MLHVCAZ]*)/gi)) {
    const v = (args.match(/-?\d*\.?\d+/g) ?? []).map(Number);
    const op = cmd.toUpperCase();
    if (op === 'Z') {
      [x, y] = start;
      continue;
    }
    // A command's numbers can run on for more than one segment; a relative one counts from where the last ended.
    for (let i = 0; i + size[op] <= v.length; i += size[op]) {
      const ox = cmd === op ? 0 : x;
      const oy = cmd === op ? 0 : y;
      if (op === 'H' || op === 'V') {
        if (op === 'H') x = v[i] + ox;
        else y = v[i] + oy;
        out.push([x, y]);
      } else if (op === 'A') {
        // A circular arc: its centre from the two ends, the radius and the flags, then points along it.
        const [r, , , large, sweep] = v.slice(i, i + 5);
        const x2 = v[i + 5] + ox;
        const y2 = v[i + 6] + oy;
        const mx = (x - x2) / 2;
        const my = (y - y2) / 2;
        const k = (large !== sweep ? 1 : -1) * Math.sqrt(Math.max(0, (r * r - (mx * mx + my * my)) / (mx * mx + my * my)));
        const cx = k * my + (x + x2) / 2;
        const cy = -k * mx + (y + y2) / 2;
        const a0 = Math.atan2(y - cy, x - cx);
        let a1 = Math.atan2(y2 - cy, x2 - cx);
        if (sweep && a1 < a0) a1 += 2 * Math.PI;
        if (!sweep && a1 > a0) a1 -= 2 * Math.PI;
        for (let j = 0; j <= 24; j++) out.push([cx + r * Math.cos(a0 + ((a1 - a0) * j) / 24), cy + r * Math.sin(a0 + ((a1 - a0) * j) / 24)]);
        [x, y] = [x2, y2];
      } else {
        for (let j = i; j < i + size[op]; j += 2) out.push([v[j] + ox, v[j + 1] + oy]);
        [x, y] = [v[i + size[op] - 2] + ox, v[i + size[op] - 1] + oy];
        if (op === 'M' && i === 0) start = [x, y];
      }
    }
  }
  return out;
}

const html = (el: ReactElement) => renderToStaticMarkup(el);
const paths = (markup: string) => [...markup.matchAll(/ d="([^"]+)"/g)].map((m) => m[1]);

describe('the interface icons', () => {
  it('draw every glyph inside the grid, a bold line clear of its edge', () => {
    for (const name of names) {
      const g = glyph(name);
      const lines = [g.o, g.m, g.x, g.s].flatMap((d) => (d ? bound(d) : []));
      const sparks = [g.f, g.fb, g.fi, g.fib].flatMap((d) => (d ? bound(d) : []));
      expect(lines.length + sparks.length, name).toBeGreaterThan(0);
      for (const [px, py] of lines) {
        for (const p of [px, py]) {
          expect(p, name).toBeGreaterThanOrEqual(LINE.bold / 2);
          expect(p, name).toBeLessThanOrEqual(256 - LINE.bold / 2);
        }
      }
      for (const p of sparks.flat()) {
        expect(p, name).toBeGreaterThanOrEqual(0);
        expect(p, name).toBeLessThanOrEqual(256);
      }
      // A spark comes in both sizes, or not at all.
      expect(!!g.f, name).toBe(!!g.fb);
      expect(!!g.fi, name).toBe(!!g.fib);
    }
  });

  it('export one component per glyph, drawn on the 256 grid with the pen line', () => {
    const exported = Object.entries(icons).filter(([, v]) => typeof v === 'function');
    expect(exported.map(([k]) => k).sort()).toEqual([...names].sort());
    for (const [name, Icon] of exported) {
      const markup = html(createElement(Icon as icons.Icon, { size: 16 }));
      expect(markup, name).toContain('viewBox="0 0 256 256"');
      if (paths(markup).length && strokesOf(name as GlyphName)) {
        expect(markup, name).toContain(`stroke-width="${LINE.regular}"`);
        expect(markup, name).toContain('stroke-linecap="round"');
      }
    }
    expect(html(createElement(icons.Check, { weight: 'bold' }))).toContain(`stroke-width="${LINE.bold}"`);
    // The bold sparks are the larger ones.
    expect(paths(html(createElement(icons.DotsThree, { weight: 'bold' })))).toEqual([glyph('DotsThree').fb]);
  });

  it('cut a solid icon’s marks out with a mask of its own, and draw a body with nothing to cut simply solid', () => {
    const two = html(createElement('div', null, createElement(icons.CheckCircle, { weight: 'fill' }), createElement(icons.CheckCircle, { weight: 'fill' })));
    const ids = [...two.matchAll(/<mask id="([^"]+)"/g)].map((m) => m[1]);
    expect(ids.length).toBe(2);
    expect(new Set(ids).size).toBe(2);
    for (const id of ids) expect(two).toContain(`url(#${id})`);
    expect(html(createElement(icons.Stop, { weight: 'fill' }))).not.toContain('<mask');
    // Plan mode's mark: the needle solid, the dial still a line, so it weighs what the shield and the clip beside it do.
    const plan = html(createElement(icons.Compass, { weight: 'fill' }));
    expect(plan).not.toContain('<mask');
    expect(plan).toMatch(new RegExp(`<path d="${escape(glyph('Compass').o!)}" stroke="currentColor" stroke-width="${LINE.regular}"`));
    expect(plan).toMatch(new RegExp(`<path d="${escape(glyph('Compass').x!)}" fill="none"`));
  });

  it('cut a gap for a slash in every weight, with a mask of its own per icon', () => {
    for (const weight of ['regular', 'bold', 'fill', 'duotone'] as const) {
      const two = html(createElement('div', null, createElement(icons.ShieldSlash, { weight }), createElement(icons.ShieldSlash, { weight })));
      const ids = [...two.matchAll(/<mask id="([^"]+)"/g)].map((m) => m[1]);
      expect(new Set(ids).size, weight).toBe(ids.length);
      expect(ids.length, weight).toBe(2);
      expect(paths(two).filter((d) => d === glyph('ShieldSlash').s).length, weight).toBe(4);
    }
  });

  it('share the drawing of a weight that cuts nothing between every instance', () => {
    const kids = (el: unknown) => (el as ReactElement<{ children: unknown }>).props.children;
    const draw = icons.Copy as (p: icons.IconProps) => ReactElement;
    expect(kids(draw({ size: 14 }))).toBe(kids(draw({ size: 20, className: 'x' })));
    expect(kids(draw({ weight: 'bold' }))).toBe(kids(draw({ weight: 'bold' })));
    expect(kids(draw({ weight: 'bold' }))).not.toBe(kids(draw({})));
  });

  it('write the same drawing as markup for HTML built outside React', () => {
    for (const name of names) {
      if (glyph(name).s) {
        expect(() => glyphMarkup(name, 16, 'mark'), name).toThrow(/slashed/);
        continue;
      }
      for (const weight of ['regular', 'bold'] as const) {
        const markup = glyphMarkup(name, 13, 'file-ref-icon', weight);
        const Icon = icons[name as keyof typeof icons] as icons.Icon;
        const react = html(createElement(Icon, { size: 13, weight }));
        expect(paths(markup), `${name} ${weight}`).toEqual(paths(react));
        expect(markup).toContain('class="file-ref-icon"');
        expect(markup).toContain('aria-hidden="true"');
        if (paths(markup).length && strokesOf(name)) expect(markup).toContain(`stroke-width="${LINE[weight]}"`);
      }
    }
  });

  it('come from no icon library', () => {
    const web = path.join(import.meta.dirname, '..');
    const pkg = JSON.parse(fs.readFileSync(path.join(web, 'package.json'), 'utf8'));
    expect(Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).filter((k) => /icon|phosphor|lucide|heroicons|feather/i.test(k))).toEqual([]);
    const files = (fs.readdirSync(path.join(web, 'src'), { recursive: true }) as string[]).filter((f) => /\.(ts|tsx)$/.test(f));
    for (const f of files) expect(fs.readFileSync(path.join(web, 'src', f), 'utf8'), f).not.toMatch(/from ['"](@phosphor-icons|lucide|@heroicons|react-icons)/);
  });
});

/** Whether a glyph has lines, not sparks alone. */
function strokesOf(name: GlyphName): boolean {
  const g = glyph(name);
  return !!(g.o || g.m || g.x);
}

function escape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
