import type { Session } from '@favilla/core';
import { VERSION, homePath } from '@favilla/core';
import { deriveCliStarGrid, PRISM_GRID } from '@favilla/core/brand/mark';
import { fmtTokens } from './format';
import { t } from './i18n';
import { clip } from './text';
import { bold, paint } from './theme';

/**
 * Favilla's Minimalist Astroid Starburst with Negative-Space `+` Heart & Leapt `+` Satellite Spark,
 * rendered on a symmetric 16x17 half-block grid (8 terminal lines x 17 columns) using ONLY pure
 * theme-native monochrome greys (`ink`, `muted`, `faint` — zero chromatic hues, zero `\x1b[48;` fills).
 *
 * 5-Stage Quantum `+` Leap Choreography (shared with web LaunchIntro.tsx):
 *   0: a lone `+` spark ignites at the center
 *   1: the center `+` inverts into negative space as the inner star ring locks around it
 *   2: four orthogonal rays pulse outward along N / S / E / W
 *   3: outer stepped ray tips complete the 4-fold astroid starburst
 *   4: the displaced `+` spark materializes in the upper-right (settled emblem)
 */
export const CLI_STAR_GRID = deriveCliStarGrid();
export const CLI_PRISM_COLS = PRISM_GRID;
export const CLI_PRISM_ROWS = CLI_STAR_GRID.length / 2;
export type PrismStage = 0 | 1 | 2 | 3 | 4;

export function supportsHalfBlocks(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (env.TERM === 'dumb') return false;
  return (
    platform !== 'win32' ||
    Boolean(env.WT_SESSION || env.TERM_PROGRAM || env.COLORTERM || env.MSYSTEM || env.TERM || env.ConEmuANSI === 'ON')
  );
}

function cellAtStage(c: number, r: number, stage: PrismStage): string {
  // Stage 0: the `+` spark originates right inside the center cavity before leaping out!
  if (stage === 0) {
    if ((r === 7 || r === 8) && c >= 7 && c <= 9) return c === 8 ? '#' : 'o';
    if ((r === 6 || r === 9) && c === 8) return 'o';
    return '.';
  }

  const ch = CLI_STAR_GRID[r][c];
  if (ch === '.') return '.';

  // Upper-right leapt `+` satellite spark & mote (`c >= 12 && r <= 3`)
  if (c >= 12 && r <= 3) return stage >= 4 ? ch : '.';

  const dr = Math.min(Math.abs(r - 7), Math.abs(r - 8));
  const dc = Math.abs(c - 8);
  const dist = Math.max(dr, dc);

  if (stage === 1) return dist <= 3 ? ch : '.';
  if (stage === 2) return dist <= 5 ? ch : '.';
  return ch;
}

const TONE_RANK: Record<string, number> = { '#': 3, o: 2, '+': 1 };

function toneRole(ch: string): 'ink' | 'muted' | 'faint' {
  if (ch === '#') return 'ink';
  if (ch === 'o') return 'muted';
  return 'faint';
}

/** Renders the 8-line x 17-column monochrome Astroid Starburst at stage 0..4 (zero background ANSI). */
export function prismLines(stage: PrismStage = 4, unicode = supportsHalfBlocks()): string[] {
  if (!unicode) {
    const leap = stage >= 4 ? ' +' : '  ';
    if (stage === 0) {
      return [
        '                 ',
        '                 ',
        '        +        ',
        '       +++       ',
        '        +        ',
        '                 ',
        '                 ',
        '                 ',
      ].map((row) => paint('muted', row));
    }
    return [
      `        .    ${leap}  `,
      '        |        ',
      '      .# #.      ',
      '  --###   ###--  ',
      '  --###   ###--  ',
      '      .# #.      ',
      '        |        ',
      '        .        ',
    ].map((row) => paint('muted', row));
  }

  const lines: string[] = [];
  for (let pair = 0; pair < CLI_PRISM_ROWS; pair++) {
    const rTop = pair * 2;
    const rBot = pair * 2 + 1;
    let out = '';
    for (let c = 0; c < CLI_PRISM_COLS; c++) {
      const top = cellAtStage(c, rTop, stage);
      const bot = cellAtStage(c, rBot, stage);
      if (top === '.' && bot === '.') {
        out += ' ';
      } else if (top !== '.' && bot === '.') {
        out += paint(toneRole(top), '▀');
      } else if (top === '.' && bot !== '.') {
        out += paint(toneRole(bot), '▄');
      } else {
        const dominant = (TONE_RANK[top] ?? 0) >= (TONE_RANK[bot] ?? 0) ? top : bot;
        out += paint(toneRole(dominant), '█');
      }
    }
    lines.push(out);
  }
  return lines;
}

/** Composes the CLI session banner with the 8-line monochrome Starburst beside the masthead. */
export function formatPrismBanner(
  session: Session,
  width: number,
  stage: PrismStage = 4,
  unicode = supportsHalfBlocks(),
): string {
  const m = session.modelInfo;
  if (width < 62 || !unicode) {
    const modelMeta = width < 68 ? `${m.ref} · ${fmtTokens(m.contextWindow)}` : `${m.name} · ${m.ref} · ${fmtTokens(m.contextWindow)}`;
    return [
      clip(`${paint('ink', unicode ? '✦' : '+')} ${bold('Favilla')} ${paint('faint', VERSION)}  ${paint('muted', modelMeta)}`, width),
      paint('faint', clip(`  ${homePath(session.meta.cwd)}`, width)),
      paint('faint', clip(`  ${t('/help for keys and commands · esc esc goes back')}`, width)),
    ].join('\n');
  }

  const gutter = CLI_PRISM_COLS + 3;
  const textWidth = Math.max(20, width - gutter);
  const modelMeta = textWidth < 56 ? `${m.ref} · ${fmtTokens(m.contextWindow)}` : `${m.name} · ${m.ref} · ${fmtTokens(m.contextWindow)}`;
  const copy = [
    '',
    '',
    clip(`${bold('Favilla')} ${paint('faint', VERSION)}  ${paint('muted', modelMeta)}`, textWidth),
    paint('faint', clip(homePath(session.meta.cwd), textWidth)),
    paint('faint', clip(t('/help for keys and commands · esc esc goes back'), textWidth)),
    '',
    '',
    '',
  ];
  const art = prismLines(stage, unicode);
  return art.map((left, i) => (copy[i] ? `${left}   ${copy[i]}` : left)).join('\n');
}

/**
 * Plays a crisp ~260ms 5-frame Quantum `+` Leap animation in place before Ink mounts,
 * then rewinds cleanly so Ink's Static banner lands on the exact same coordinates.
 */
export async function playPrismIntro(
  session: Session,
  width: number,
  stdout: Pick<NodeJS.WriteStream, 'isTTY' | 'write'> = process.stdout,
  stepMs = 58,
): Promise<void> {
  if (!stdout.isTTY || width < 62 || !supportsHalfBlocks()) return;
  for (const stage of [0, 1, 2, 3, 4] as const) {
    if (stage > 0) stdout.write(`\x1b[${CLI_PRISM_ROWS - 1}A\r\x1b[J`);
    stdout.write(formatPrismBanner(session, width, stage));
    if (stage < 4) await new Promise((r) => setTimeout(r, stepMs));
  }
  await new Promise((r) => setTimeout(r, Math.min(70, stepMs)));
  stdout.write(`\x1b[${CLI_PRISM_ROWS - 1}A\r\x1b[J`);
}
