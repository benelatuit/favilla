import { useLayoutEffect, type RefObject } from 'react';

/**
 * What the composer's row lets go of, in order, when it has no room for every word, each step by the parts that
 * composer.css takes out of the row under `.composer-bar[data-give~=step]`. The model's name is the most important
 * word on the row, so it is cut only once all of these are out. First the carets of the plan and permission menus
 * (the model keeps its own, and the effort's ember has none), then the context reading. Then
 * the plan word and the permission word, whose icons keep the state in their fill and ink, and then the name of the
 * effort's level beside its ember. The context ruler goes last.
 */
export const GIVE_WAY = [
  ['caret', ':is(.mode-select, .guard-select) > .select-caret'],
  ['reading', '.gauge-value'],
  ['mode', '.mode-select > .select-value'],
  ['guard', '.guard-select > .select-value'],
  ['effort', '.effort > .effort-name'],
  ['gauge', '.gauge'],
] as const;

/**
 * How many steps the row takes: none while everything it holds fits, otherwise the fewest that make room, or all of
 * them. `needed` is the row's width with every part shown, `freed[i]` what step i gives back and `taken` how many the
 * row has taken now. A step is taken when the row is half a pixel short and given back when it has half a pixel to
 * spare: widths read in one state and in another can differ by a fraction, and a row on the edge would go back and
 * forth.
 */
export function stepsToTake(needed: number, room: number, freed: readonly number[], taken = 0): number {
  const count = (slack: number) => {
    let k = 0;
    for (let left = needed; left > room + slack && k < freed.length; k++) left -= freed[k];
    return k;
  };
  return Math.min(Math.max(taken, count(0.5)), count(-0.5));
}

const px = (value: string) => parseFloat(value) || 0;

/** How much wider the filler between the controls is than it has to be: room the row has to spare. */
const spareOf = (fill: HTMLElement) => fill.getBoundingClientRect().width - px(getComputedStyle(fill).minWidth);

/**
 * The row as it is laid out now, read as the width it would take with every part shown. A part that has given way keeps
 * its size out of the row, so what each step gives back is read the same whichever steps are taken, and so is the
 * answer. The model's picker is the only control that shrinks, so what the row lacks shows as the picker's width short
 * of what it takes with its name whole, and what it has to spare as the filler's width.
 */
function measure(bar: HTMLElement): { needed: number; freed: number[] } | null {
  const first = bar.firstElementChild;
  const last = bar.lastElementChild;
  const fill = bar.querySelector<HTMLElement>('.composer-fill');
  if (!first || !last || !fill || !bar.getClientRects().length) return null;
  const gaps = new Map<Element, number>();
  // The gap a part leaves in what holds it when it goes.
  const gap = (part: Element) => {
    const box = part.parentElement;
    if (!box) return 0;
    let g = gaps.get(box);
    if (g === undefined) gaps.set(box, (g = px(getComputedStyle(box).columnGap)));
    return g;
  };
  const width = (part: Element) => part.getBoundingClientRect().width;
  const used = last.getBoundingClientRect().right - first.getBoundingClientRect().left;
  const spare = spareOf(fill);
  // Squeezed, the picker can be narrower than its own icon and caret, which then spill out of it: what it lacks is
  // read from what it holds, the name at its whole width up to its cap.
  let short = 0;
  const picker = bar.querySelector<HTMLElement>('.model-select');
  const name = picker?.querySelector<HTMLElement>('.select-value');
  if (picker && name) {
    const style = getComputedStyle(picker);
    let whole = px(style.paddingLeft) + px(style.paddingRight) + px(style.borderLeftWidth) + px(style.borderRightWidth);
    let shown = 0;
    for (const child of picker.children) {
      if (!child.getClientRects().length || getComputedStyle(child).position === 'absolute') continue;
      let w = width(child);
      if (child === name) {
        const cap = parseFloat(getComputedStyle(name).maxWidth);
        const full = Math.min(name.scrollWidth, Number.isFinite(cap) ? cap : Infinity);
        // scrollWidth is a whole number: within a pixel of what is shown, the name is whole.
        if (full - w >= 1) w = full;
      }
      whole += (shown++ ? gap(child) : 0) + w;
    }
    short = whole - width(picker);
    if (short < 0.5) short = 0;
  }
  const parts = GIVE_WAY.map(([, selector]) => [...bar.querySelectorAll(selector)]);
  const taken = new Set(bar.dataset.give ? bar.dataset.give.split(' ') : []);
  const freed = parts.map((list, i) =>
    list.reduce((sum, part) => {
      let w = width(part);
      if (!w) return sum;
      // A part inside it that an earlier step takes (the reading inside the ruler) is counted by that step.
      for (let j = 0; j < i; j++) {
        if (taken.has(GIVE_WAY[j][0])) continue;
        for (const inner of parts[j]) if (part.contains(inner) && width(inner)) w -= width(inner) + gap(inner);
      }
      return sum + w + gap(part);
    }, 0),
  );
  const back = GIVE_WAY.reduce((sum, [step], i) => (taken.has(step) ? sum + freed[i] : sum), 0);
  return { needed: used - spare + short + back, freed };
}

/** Takes the fewest steps that give the row room. */
function apply(bar: HTMLElement, room: number, known: { needed: number; freed: number[] }): void {
  const now = bar.dataset.give ?? '';
  const k = stepsToTake(known.needed, room, known.freed, now ? now.split(' ').length : 0);
  const give = GIVE_WAY.slice(0, k)
    .map(([step]) => step)
    .join(' ');
  if (now === give) return;
  if (give) bar.dataset.give = give;
  else delete bar.dataset.give;
}

/**
 * Keeps the composer's row fitted: when its width changes (the window, a side column docking) and when what it holds
 * changes (another model, effort, mode or language, the context reading, a control that comes or goes, the fonts
 * arriving, the spacing of a phone). What is watched is the row and parts whose size no step changes, so a fit never
 * sets off another. The row is read only as the watcher reports, after the browser has laid the page out and before it
 * paints, so reading it never makes the browser lay the page out once more. While every word has room it reads the
 * filler alone, and a change of the row's width once it is short, as while a window is dragged, is only arithmetic on
 * what was read when the contents last changed.
 */
export function useComposerFit(bar: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    const el = bar.current;
    const fill = el?.querySelector<HTMLElement>('.composer-fill');
    if (!el || !fill || typeof ResizeObserver === 'undefined') return;
    let known: ReturnType<typeof measure> = null;
    let room = 0;
    const sizes = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.target === el) room = entry.contentRect.width;
        else known = null;
      }
      if (!known && !el.dataset.give && spareOf(fill) >= 0.5) return;
      known ??= measure(el);
      if (known) apply(el, room, known);
    });
    // Watched afresh when the row's contents change, so a control that has just come is watched too. Each element
    // watched anew reports its size once, and that report reads the row again. The ruler's track stands for the
    // spacing that changes on a phone, which no part shows.
    const watch = () => {
      known = null;
      sizes.disconnect();
      sizes.observe(el);
      for (const [step, selector] of GIVE_WAY) if (step !== 'gauge') for (const part of el.querySelectorAll(selector)) sizes.observe(part);
      for (const track of el.querySelectorAll('.gauge-track')) sizes.observe(track);
    };
    const contents = new MutationObserver(watch);
    contents.observe(el, { childList: true, subtree: true, characterData: true });
    // A pointer that changes kind changes the row's spacing, and fonts that arrive the name's width, and neither need
    // change anything watched: the row is read again as when its contents change.
    const pointer = typeof matchMedia === 'function' ? matchMedia('(pointer: coarse)') : null;
    const fonts = typeof document.fonts?.addEventListener === 'function' ? document.fonts : null;
    pointer?.addEventListener('change', watch);
    fonts?.addEventListener('loadingdone', watch);
    watch();
    return () => {
      sizes.disconnect();
      contents.disconnect();
      pointer?.removeEventListener('change', watch);
      fonts?.removeEventListener('loadingdone', watch);
    };
  }, [bar]);
}
