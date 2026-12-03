import { describe, expect, it } from 'vitest';
import { readStyles } from './styles';

// Every sheet, those in folders as well (timeline/*.css), without their comments.
const css = readStyles({ comments: false });

/** Splits on the commas outside brackets. */
function split(list: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < list.length; i++) {
    if (list[i] === '(' || list[i] === '[') depth++;
    else if (list[i] === ')' || list[i] === ']') depth--;
    else if (list[i] === ',' && depth === 0) {
      out.push(list.slice(start, i));
      start = i + 1;
    }
  }
  out.push(list.slice(start));
  return out.map((s) => s.trim().replace(/\s+/g, ' ').replace(/"/g, "'")).filter(Boolean);
}

/** A selector, with a list in :where() or :is() standing for each of its parts. */
function parts(selector: string): string[] {
  const group = /^:(?:where|is)\((.*)\)$/.exec(selector);
  return group ? split(group[1]) : [selector];
}

/** Properties a theme switch changes, so a transition on one of them would ease the switch. */
const COLOUR = /^(all|background(-color)?|color|border(-\w+)?(-color)?|box-shadow|outline(-color)?|text-decoration(-color)?|fill|stroke|caret-color|accent-color)$/;

describe('the repaint rule of a theme switch', () => {
  const repaint = /\.is-repainting\s*:is\(([^{]*)\)\s*\{/.exec(css['base.css']);
  const listed = new Set(split(repaint?.[1] ?? ''));

  it('reads the sheets split into folders as well as those at the top', () => {
    expect(Object.keys(css)).toContain('base.css');
    expect(Object.keys(css).filter((f) => f.startsWith('timeline/')).length).toBeGreaterThanOrEqual(5);
    // The timeline's own sheet only gathers its parts, so a rule cannot hide in it outside the scan.
    expect(css['timeline.css'].replace(/@import '[^']+';/g, '').trim()).toBe('');
  });

  it('names every control that eases a colour', () => {
    expect(repaint).not.toBeNull();
    const missing: string[] = [];
    for (const [file, text] of Object.entries(css)) {
      for (const [, selectors, body] of text.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        for (const [, property, value] of body.matchAll(/(?:^|;)\s*(transition|transition-property)\s*:\s*([^;]+)/g)) {
          const eases = split(value).some((part) => COLOUR.test(part.split(' ')[0]));
          if (!eases || (property === 'transition' && /^none/.test(value.trim()))) continue;
          for (const selector of split(selectors).flatMap(parts)) if (!listed.has(selector)) missing.push(`${file}: ${selector}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });
});
