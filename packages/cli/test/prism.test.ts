import { afterEach, describe, expect, it } from 'vitest';
import { CLI_PRISM_COLS, CLI_PRISM_ROWS, formatPrismBanner, playPrismIntro, prismLines, supportsHalfBlocks } from '../src/tui/prism';
import { cols, strip } from '../src/tui/text';
import { setTerminalTheme } from '../src/tui/theme';

const fakeSession = {
  modelInfo: { name: 'Gemini 4 Carbon', ref: 'pg/gemini-4-carbon', contextWindow: 262144 },
  meta: { cwd: '/workspace/demo' },
} as never;

afterEach(() => {
  setTerminalTheme('dark');
});

describe('CLI Monochrome Astroid Starburst & Quantum + Leap', () => {
  it('ignites center + spark -> inverts to negative-space heart -> expands 4 rays -> leaps + spark to upper-right', () => {
    const stages = ([0, 1, 2, 3, 4] as const).map((s) => prismLines(s, true));
    const plain = stages.map((lines) => lines.map(strip));
    const lit = (s: string) => s.replace(/ /g, '').length;

    expect(plain[4]).toHaveLength(CLI_PRISM_ROWS);
    for (const line of plain[4]) expect(cols(line)).toBe(CLI_PRISM_COLS);

    // Stage 0: center cell (col 8 on line 3) is filled by the origin + spark!
    expect(plain[0][3][8]).toBe('█');
    // Stage 1: center cell (col 8 on lines 3 & 4) inverts into negative space (' ') as the star ring forms around it!
    expect(plain[1][3][8]).toBe(' ');
    expect(plain[1][4][8]).toBe(' ');
    expect(lit(plain[1][3])).toBeGreaterThan(lit(plain[0][3]));

    // Stages 2 & 3 expand the 4 orthogonal arms outward
    expect(lit(plain[2][3])).toBeGreaterThan(lit(plain[1][3]));
    expect(lit(plain[3][3])).toBeGreaterThan(lit(plain[2][3]));
    expect(lit(plain[3][0].slice(11))).toBe(0);

    // Stage 4 materializes the leapt + satellite spark in the upper-right (cols >= 12)
    expect(lit(plain[4][0].slice(11))).toBeGreaterThan(0);
    expect(lit(plain[4][1].slice(11))).toBeGreaterThan(0);
  });

  it('uses strictly achromatic R === G === B greys and zero background ANSI on both dark and light themes', () => {
    const fgRe = /\x1b\[38;2;(\d+);(\d+);(\d+)m/g;
    for (const mode of ['dark', 'light'] as const) {
      setTerminalTheme(mode);
      const rendered = formatPrismBanner(fakeSession, 92, 4, true);
      expect(rendered).not.toContain('\x1b[48;');
      const matches = [...rendered.matchAll(fgRe)];
      expect(matches.length).toBeGreaterThan(0);
      for (const [, r, g, b] of matches) {
        expect(r).toBe(g);
        expect(g).toBe(b);
      }
    }
  });

  it('fits within width budget on wide, narrow, and legacy non-unicode consoles', () => {
    const wide = formatPrismBanner(fakeSession, 90, 4, true).split('\n');
    expect(wide).toHaveLength(CLI_PRISM_ROWS);
    for (const line of wide) expect(cols(line)).toBeLessThanOrEqual(90);
    expect(strip(wide.join('\n'))).toContain('Favilla');

    const narrow = formatPrismBanner(fakeSession, 52, 4, true).split('\n');
    expect(narrow).toHaveLength(3);
    for (const line of narrow) expect(cols(line)).toBeLessThanOrEqual(52);

    expect(supportsHalfBlocks({ WT_SESSION: '1' }, 'win32')).toBe(true);
    expect(supportsHalfBlocks({}, 'win32')).toBe(false);
    const ascii = prismLines(4, false).map(strip);
    expect(ascii).toHaveLength(CLI_PRISM_ROWS);
    expect(ascii.join('\n')).not.toMatch(/[▀▄█]/);
  });

  it('plays 5-stage in-place TTY intro and rewinds cleanly before Ink mounts', async () => {
    const chunks: string[] = [];
    await playPrismIntro(fakeSession, 88, {
      isTTY: true,
      write: (s: string | Uint8Array) => {
        chunks.push(String(s));
        return true;
      },
    }, 1);
    expect(chunks.length).toBeGreaterThanOrEqual(6);
    expect(chunks.at(-1)).toBe(`\x1b[${CLI_PRISM_ROWS - 1}A\r\x1b[J`);
  });
});
