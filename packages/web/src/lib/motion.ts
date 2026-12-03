/**
 * A duration as the stylesheet gives it, in milliseconds. The build writes 200ms as .2s: read as a bare number that
 * was 0.2, and every motion timed from the tokens ran in no time at all in the app while it ran in the dev server.
 */
export function toMs(value: string, fallback: number): number {
  const v = value.trim();
  const n = parseFloat(v);
  if (!Number.isFinite(n)) return fallback;
  return v.endsWith('ms') ? n : v.endsWith('s') ? n * 1000 : n;
}

/** The motion tokens from the stylesheet, and whether the system asks for less motion. */
export function motion(): { fast: number; slow: number; ease: string; still: boolean } {
  const css = getComputedStyle(document.documentElement);
  const ms = (name: string, d: number) => toMs(css.getPropertyValue(name), d);
  return { fast: ms('--fast', 120), slow: ms('--slow', 200), ease: css.getPropertyValue('--ease').trim() || 'ease-out', still: matchMedia('(prefers-reduced-motion: reduce)').matches };
}
