import { describe, expect, it } from 'vitest';
import { toMs } from '../src/lib/motion';

describe('the motion tokens', () => {
  it('reads a duration in either unit, as the dev server and the build write it', () => {
    expect(toMs('200ms', 1)).toBe(200);
    expect(toMs('.2s', 1)).toBe(200);
    expect(toMs(' 0.12s', 1)).toBe(120);
    expect(toMs('0s', 1)).toBe(0);
  });

  it('falls back when the stylesheet gives nothing', () => {
    expect(toMs('', 180)).toBe(180);
    expect(toMs('fast', 120)).toBe(120);
  });
});
