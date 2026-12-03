import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildBranchFamilies, lineageGeneration } from '../src/lib/branchTree';
import { place } from '../src/components/ui/Popover';
import type { SessionListItem } from '../src/lib/types';

function item(id: string, overrides: Partial<SessionListItem> = {}): SessionListItem {
  return {
    id,
    title: overrides.title ?? `Session ${id}`,
    cwd: 'C:/Projects/demo',
    created: overrides.created ?? 1000,
    updated: overrides.updated ?? 1000,
    provider: 'pg',
    model: 'gemini-4-carbon',
    effort: 'high',
    mode: 'build',
    profile: 'default',
    live: overrides.live ?? null,
    ...overrides,
  };
}

describe('v28 sidebar branch tree & popover viewport anchoring', () => {
  it('threads multi-generation branches with stable chronological locus tags, tree rails, and family activity sorting', () => {
    const olderRoot = item('r-old', { title: '旧主线', created: 100, updated: 500 });
    const root = item('r1', { title: '重构分支体验', created: 200, updated: 300 });
    const b1 = item('b1', {
      title: '重构分支体验',
      created: 210,
      updated: 350,
      branchOf: { id: 'r1', title: '重构分支体验', message: 'm1' },
    });
    const b2 = item('b2', {
      title: '尝试树状折叠轨',
      created: 220,
      updated: 900,
      branchOf: { id: 'r1', title: '重构分支体验', message: 'm2' },
    });
    const b1_1 = item('b1_1', {
      title: '细化三代圆角导轨',
      created: 230,
      updated: 950,
      branchOf: { id: 'b1', title: '重构分支体验', message: 'm3', depth: 2, rootId: 'r1' },
    });

    const families = buildBranchFamilies([b1_1, b2, olderRoot, b1, root], 'b1_1');
    expect(families.map((f) => f.root.id)).toEqual(['r1', 'r-old']);

    const main = families[0];
    expect(main.totalBranches).toBe(3);
    expect(main.hasActiveOrBusyDescendant).toBe(true);
    expect(main.nodes.map((n) => ({ id: n.item.id, depth: n.depth, gen: n.generation, locus: n.locus, rails: n.rails, same: n.sameTitleAsParent }))).toEqual([
      { id: 'r1', depth: 0, gen: 0, locus: '', rails: [], same: false },
      { id: 'b1', depth: 1, gen: 1, locus: '1', rails: ['tee'], same: true },
      { id: 'b1_1', depth: 2, gen: 2, locus: '1.1', rails: ['pipe', 'elbow'], same: false },
      { id: 'b2', depth: 1, gen: 1, locus: '2', rails: ['elbow'], same: false },
    ]);

    // Generations count listed ancestors only: with `b1` gone, `b1_1` hangs on its root `r1`, and with every ancestor
    // gone it is no live branch, whatever depth its own metadata recorded.
    expect(lineageGeneration(b1_1, new Map([[root.id, root], [b1_1.id, b1_1]]))).toBe(1);
    expect(lineageGeneration(b1_1, new Map([[b1_1.id, b1_1]]))).toBe(0);
  });

  it('keeps top-start popovers above bottom triggers even in short windows without negative top clamping', () => {
    const prevWin = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = { innerWidth: 1282, innerHeight: 436 };
    try {
      // Trigger near bottom of a 436px window ([img-149]): `top` clamps cleanly to margin `8` instead of negative `-72`.
      const pos = place({ x: 148, y: 376, w: 132, h: 32 }, { width: 340, height: 500 }, 'top-start', 6);
      expect(pos.left).toBe(148);
      expect(pos.top).toBe(8);
    } finally {
      if (prevWin === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window?: unknown }).window = prevWin;
    }
  });
});

describe('the height of a floating plate', () => {
  const read = (file: string) => fs.readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');

  // An inline max-height of the window's room beat the model list's own cap, and with a few providers open it ran up
  // the whole window as one narrow strip: the room goes over as a variable, and each plate takes the smaller.
  it('passes the room the window leaves as a variable, never as an inline max-height', () => {
    const popover = read('components/ui/Popover.tsx');
    expect(popover).toMatch(/'--pop-max-h': `\$\{pos\.maxHeight\}px`/);
    expect(popover).not.toMatch(/maxHeight: pos\.maxHeight/);
    const css = read('styles/controls.css').replace(/\s+/g, ' ');
    expect(css).toContain('.popover.model-pop { display: flex; flex-direction: column; width: min(340px, calc(100vw - 16px)); max-width: calc(100vw - 16px); max-height: min(380px, var(--pop-max-h');
    expect(css).toContain('.popover.model-pop.is-split { width: min(440px, calc(100vw - 16px)); height: min(380px, var(--pop-max-h');
  });
});
