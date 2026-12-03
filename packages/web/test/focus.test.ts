import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { firstStep } from '../src/lib/focus';
import { readStyles } from './styles';

const css = readStyles();
const src = (rel: string) => fs.readFileSync(path.join(import.meta.dirname, '../src', rel), 'utf8');

/** The declarations of the first rule whose selector list is exactly `selector`. */
function rule(file: string, selector: string): string {
  const at = css[file].indexOf(`\n${selector} {`);
  expect(at, `${selector} in ${file}`).toBeGreaterThanOrEqual(0);
  return css[file].slice(at, css[file].indexOf('}', at));
}

describe('one focus at a time', () => {
  it('lights the chosen row first when the arrows enter a list that had none lit, then steps and stops at the ends', () => {
    expect(firstStep(-1, 1, 5, 3)).toBe(3);
    expect(firstStep(-1, -1, 5, 3)).toBe(3);
    expect(firstStep(-1, 1, 5, -1)).toBe(0);
    expect(firstStep(-1, -1, 5, -1)).toBe(4);
    expect(firstStep(-1, 1, 5, 9)).toBe(0);
    expect(firstStep(2, 1, 5, 0)).toBe(3);
    expect(firstStep(4, 1, 5, 0)).toBe(4);
    expect(firstStep(0, -1, 5, 0)).toBe(0);
    expect(firstStep(-1, 1, 0, -1)).toBe(-1);
  });

  it('gives no field a halo: a focused field shows its edge and its caret, nothing round it', () => {
    for (const [file, text] of Object.entries(css)) expect(text, file).not.toMatch(/box-shadow:\s*0 0 0 3px var\(--(accent|warn)-wash\)/);
  });

  it('marks the current settings page by its ink and weight alone, so it never looks like the focus beside the search', () => {
    const on = rule('settings.css', '.set-links button.is-on');
    expect(on).not.toMatch(/background|box-shadow|outline|border/);
    expect(on).toMatch(/font-weight: 500/);
    expect(css['settings.css']).not.toMatch(/\.set-links button\.is-on::(before|after)/);
  });

  it('opens every searchable list with no row lit, and lights one only for a query, an arrow or the pointer', () => {
    for (const file of ['components/ModelPicker.tsx', 'components/CommandPalette.tsx', 'components/FolderPicker.tsx']) {
      const text = src(file);
      expect(text, file).toMatch(/const \[active, setActive\] = useState\(-1\)/);
      expect(text, file).toMatch(/firstStep\(/);
    }
    expect(src('components/ui/Menu.tsx')).toMatch(/setActive\(byKeys\(\) && checked >= 0 \? checked : -1\)/);
  });

  it('gives the keys back when a layer closes, so the focus never drops to the page', () => {
    for (const file of ['components/CommandPalette.tsx', 'components/FolderPicker.tsx', 'components/Settings.tsx', 'components/ui/Layers.tsx']) {
      expect(src(file), file).toMatch(/useReturnFocus\(/);
    }
    expect(src('components/ui/Popover.tsx')).toMatch(/if \(held && back\) requestAnimationFrame\(\(\) => back\.isConnected && back\.focus\(\)\)/);
  });
});
