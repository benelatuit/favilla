export const PRISM_GRID = 17;
export const PRISM_ROWS = [
  '........+........',
  '........+......+.',
  '.......+o+...o...',
  '.......ooo..ooo..',
  '......+ooo+..o...',
  '.....+oo#oo+.....',
  '....+oo###oo+....',
  '..+ooo##.##ooo+..',
  '++ooo##...##ooo++',
  '..+ooo##.##ooo+..',
  '....+oo###oo+....',
  '.....+oo#oo+.....',
  '......+ooo+......',
  '.......ooo.......',
  '.......+o+.......',
  '........+........',
  '........+........',
] as const;

export type PrismTone = '#' | 'o' | '+';
export const PRISM_TONES: readonly { tone: PrismTone; opacity: number }[] = [
  { tone: '#', opacity: 1 }, { tone: 'o', opacity: 0.78 }, { tone: '+', opacity: 0.52 },
];
export type PrismRole = 'core' | 'inner' | 'outer' | 'spark' | 'mote';
export interface PrismCell { c: number; r: number; tone: PrismTone; role: PrismRole; at: number }
export const IGNITE = { spark: 90, inner: 210, outer: 340, leap: 470, mote: 560, done: 760 } as const;

function classifyCell(c: number, r: number): Pick<PrismCell, 'role' | 'at'> {
  if (c === 15 && r === 1) return { role: 'mote', at: IGNITE.mote };
  if (c >= 12 && c <= 14 && r >= 2 && r <= 4) return { role: 'spark', at: IGNITE.leap };
  const radius = Math.hypot(c - 8, r - 8);
  if (radius <= 2.3) return { role: 'core', at: IGNITE.spark };
  if (radius <= 4.3) return { role: 'inner', at: IGNITE.inner };
  return { role: 'outer', at: IGNITE.outer };
}

export const PRISM_CELLS: readonly PrismCell[] = PRISM_ROWS.flatMap((row, r) =>
  [...row].flatMap((tone, c) => tone === '#' || tone === 'o' || tone === '+' ? [{ c, r, tone, ...classifyCell(c, r) }] : []),
);

function tonePath(tone: PrismTone): string {
  return PRISM_CELLS.filter(cell => cell.tone === tone).map(({ c, r }) => `M${c} ${r}h1v1h-1z`).join('');
}
export const PRISM_TONE_PATHS: Record<PrismTone, string> = { '#': tonePath('#'), o: tonePath('o'), '+': tonePath('+') };

/** Fold the two tip pairs (keeping the north mote), then share the equator between the
 * middle half-block pairs so neither terminal line closes the negative-space heart. */
export function deriveCliStarGrid(rows: readonly string[] = PRISM_ROWS): readonly string[] {
  const fold = (tip: string, next: string) => [...next].map((ch, c) => ch === '.' ? tip[c] : ch).join('');
  const mid = Math.floor(rows.length / 2);
  return [fold(rows[0], rows[1]), ...rows.slice(2, mid + 1), ...rows.slice(mid, -2), fold(rows.at(-1)!, rows.at(-2)!)];
}

export function renderAdaptiveFaviconSvg(): string {
  const paths = PRISM_TONES.map(({ tone, opacity }) => `  <path opacity="${opacity}" d="${PRISM_TONE_PATHS[tone]}"/>`);
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${PRISM_GRID} ${PRISM_GRID}" shape-rendering="crispEdges">`,
    '  <style>path { fill: #1d1c1a } @media (prefers-color-scheme: dark) { path { fill: #eceae4 } }</style>',
    ...paths, '</svg>', '',
  ].join('\n');
}

export function formatIconGridDoc(): string {
  return [`; Favilla Star-Leap mark (${PRISM_GRID}x${PRISM_GRID})`, '; . transparent   # bright   o midtone   + faint', ...PRISM_ROWS, ''].join('\n');
}
