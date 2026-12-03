import fs from 'node:fs';
import path from 'node:path';
import { assetsDir } from '../util/paths';

const features = [
  /\b(px|pixel)\b/,
  /\b(cam3d|persp3d|mesh3d)\b/,
  /\b(stock|engrave|halftone|inkpress|gradeForUi|focalPoint)\b/,
  /\b(persp|guide|horizon|vanish|grid)\b/,
  /\b(creature|flock|animal|bird|fox|duck|owl|wing)\b/,
  /(?:\b(?:figure|bust|head|rig|umbrella)\b|\.\s*hand\s*\()/,
];
const optional: Record<string, number> = {
  'pixel.js': 1, 'cam3d.js': 2, 'print.js': 4, 'guides.js': 8, 'creatures.js': 16,
  'head.js': 32, 'figure.js': 32, 'rig.js': 32,
};
const parts = ['core', 'landscape', 'effects', 'guides', 'details', 'organic', 'creatures', 'head', 'figure', 'rig', 'mannequin', 'painter', 'finish', 'print', 'cam3d', 'pixel', 'engine'];
const bundles = new Map<number, string>();
const sources = new Map<string, string>();

function source(name: string): string {
  if (!sources.has(name)) sources.set(name, fs.readFileSync(path.join(assetsDir(), 'paint', name), 'utf8'));
  return sources.get(name)!;
}

// The legacy organic service eagerly requests guides. Quadrupeds need only the standalone FK
// solver, not the perspective ruler. Link that declaration from its owner instead of copying it.
function guideFallback(mask: number): string {
  if (mask & 8) return '';
  if (!(mask & 16)) return 'const createGuides = () => ({});';
  const pose = source('guides.js').match(/^    function pose\([^\n]*[\s\S]*?^    \}/m)?.[0];
  if (!pose) throw new Error('Missing pose declaration in paint guides');
  return `function createGuides({ W, H }) {\n${pose}\nreturn { pose }; }`;
}

function bundle(mask: number): string {
  const hit = bundles.get(mask);
  if (hit) return hit;
  const body = parts.map(part => `${part}.js`).filter(name => !optional[name] || (mask & optional[name])).map(name => {
    return `// ===== ${name} =====\n${source(name)}`;
  }).join('\n');
  // Organic constructs its guide service eagerly; pass an empty service when no guide code was requested.
  const script = `(() => {\n'use strict';\n${guideFallback(mask)}\n${body}\n})();\n`;
  bundles.set(mask, script);
  return script;
}

/** Film scripts are arbitrary JavaScript, so their runtime always exposes the complete Studio. */
export function loadPaintEngine(): string {
  return bundle((1 << features.length) - 1);
}

export function loadPaintEngineForDoc(docText: string, opts?: { pixel?: boolean; cut?: boolean }): string {
  const mask = features.reduce((bits, pattern, index) => pattern.test(docText) ? bits | (1 << index) : bits, opts?.pixel ? 1 : 0);
  return bundle(mask);
}
