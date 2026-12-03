/**
 * The interface's icons as data, drawn by design/icons/draw.ts (glyph-paths.ts) on one grid with one pen: a 256
 * square, a 16 line with round ends and joins, 24 for bold, frames 8 in from the live edge, and every dot a square
 * spark. Each glyph keeps its parts by role, so every weight comes from the one drawing: icons.tsx draws them in the
 * page, glyphMarkup() as markup for HTML built outside React (lib/markdown.ts).
 */
import { GLYPHS } from './glyph-paths';

export { GLYPHS };

export interface Glyph {
  /** The body: a closed shape, solid in the fill weight and washed in duotone. */
  o?: string;
  /** The marks on the body, cut out of it where it is solid. */
  m?: string;
  /** The other lines. */
  x?: string;
  /** The sparks off the body, at the regular and the bold size. */
  f?: string;
  fb?: string;
  /** The sparks on the body, cut out of it where it is solid. */
  fi?: string;
  fib?: string;
  /** A slash, drawn through a gap it cuts in the rest. */
  s?: string;
}

export type GlyphName = keyof typeof GLYPHS;

/** The pen, in grid units: a line grows with its icon, as type does. */
export const LINE = { regular: 16, bold: 24 } as const;

/** A glyph's lines and sparks in a weight that cuts nothing out (regular or bold): the drawing both renderers share. */
export function strokes(g: Glyph, bold: boolean): { lines: string; sparks: string } {
  return { lines: (g.o ?? '') + (g.m ?? '') + (g.x ?? ''), sparks: bold ? (g.fb ?? '') + (g.fib ?? '') : (g.f ?? '') + (g.fi ?? '') };
}

/**
 * A glyph as SVG markup, for code that writes HTML (Markdown's buttons and file references), in the regular or the bold
 * weight. A slashed glyph needs a mask with an id of its own, so only its component draws it.
 */
export function glyphMarkup(name: GlyphName, size: number, className: string, weight: 'regular' | 'bold' = 'regular'): string {
  const g: Glyph = GLYPHS[name];
  if (g.s) throw new Error(`${name} is slashed: draw it with its component`);
  const { lines, sparks } = strokes(g, weight === 'bold');
  const line = lines ? `<path d="${lines}" fill="none" stroke="currentColor" stroke-width="${LINE[weight]}" stroke-linecap="round" stroke-linejoin="round"/>` : '';
  return `<svg class="${className}" viewBox="0 0 256 256" width="${size}" height="${size}" fill="currentColor" aria-hidden="true">${line}${sparks ? `<path d="${sparks}"/>` : ''}</svg>`;
}
