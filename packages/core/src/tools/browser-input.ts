import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isInside, resolvePath } from '../util/paths';
import { scratchDir } from '../prompt/system';
import type { Point, StrokeAction } from './stroke';

/** Where an action lands: a ref from the last element list ("e12"), a CSS selector, or "text=Label". */
export type Target = string;

export type BrowserAction =
  | { click: Target | Point; double?: boolean; button?: 'left' | 'right'; hold?: boolean }
  | { hover: Target }
  | StrokeAction
  | { type: string; into?: Target }
  | { fill: Target; value: string }
  | { select: Target; option: string }
  | { check: Target }
  | { uncheck: Target }
  | { upload: Target; files: string[] }
  | { press: string }
  | { wait: number | string }
  | { scroll: number | string }
  | { back: true }
  | { forward: true }
  | { reload: true }
  | { tab: 'new' | 'close' | 'list' | number; url?: string }
  | { js: string }
  | { read: true }
  | { zoom: [number, number, number, number] }
  | { measure: true };

export const ACTION_KEYS = ['click', 'hover', 'stroke', 'type', 'fill', 'select', 'check', 'uncheck', 'upload', 'press', 'wait', 'scroll', 'back', 'forward', 'reload', 'tab', 'js', 'read', 'zoom', 'measure'];
const targetKeys = ['click', 'hover', 'into', 'fill', 'select', 'check', 'uncheck', 'upload', 'wait', 'scroll'];

export function actionTarget(a: BrowserAction) {
  const action = a as Record<string, unknown>;
  const key = targetKeys.find(k => k in action);
  if (!key) return { action: a };
  const value = action[key];
  if (typeof value === 'string') return { action: a, target: value };
  if (key === 'click' && Array.isArray(value) || (key === 'wait' || key === 'scroll') && typeof value === 'number') return { action: a };
  const selector = (value as { selector?: unknown } | null)?.selector;
  if (typeof selector === 'string') return { action: { ...a, [key]: selector }, target: selector };
  throw new Error(`${key} needs a ref or selector, received ${JSON.stringify(value)?.slice(0, 100)}.`);
}

export interface BrowserInput {
  /** A URL (a local dev server works) or an HTML file; without it, the page from the last call. */
  url?: string;
  actions?: BrowserAction[];
  width?: number;
  height?: number;
  fullPage?: boolean;
  /** Run actions on an open or newly opened page and return text/JS/measure outputs without a screenshot or DOM snapshot. */
  observe?: boolean;
  /** Verify desktop (1280×800) and mobile (390×844) in one call with defect-only ergonomics & design-bar checks. */
  checkWidths?: boolean;
  /** Bring the browser up as a window the user can watch (and use: to sign in, say). */
  show?: boolean;
  /** Screenshot pixel ratio: 1 (default) or 2 when inspecting fine visual detail. */
  scale?: 1 | 2;
  /** Save an exact 1× width×height PNG of the viewport to this file path. */
  out?: string;
  /** On repeated shots of the same URL & viewport, crop attached screenshot to the changed pixel bounding box when <= 45% changed. */
  diffOnly?: boolean;
}

export function navigationUrl(cwd: string, input: string): string {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(input) || input.startsWith('about:') ? input : pathToFileURL(resolvePath(cwd, input)).href;
}

/** Check the entire batch before the first action. Local inputs must already exist. */
export function confinedBrowserInputs(cwd: string, input: BrowserInput): string | undefined {
  const local = (abs: string) => {
    const roots = [cwd, scratchDir(cwd)];
    if (!roots.some(root => isInside(root, abs) && fs.existsSync(root) && isInside(fs.realpathSync(root), fs.realpathSync(abs))))
      throw new Error('local file is outside the workspace');
  };
  const url = (target: string) => {
    const u = new URL(target);
    if (u.protocol === 'file:') local(fileURLToPath(u));
    else if (!['http:', 'https:'].includes(u.protocol) && u.href !== 'about:blank') throw new Error('unsupported navigation protocol');
  };
  try {
    if (input.url) url(navigationUrl(cwd, input.url));
    for (const a of input.actions ?? []) {
      if ('tab' in a && a.url) url(a.url);
      if ('upload' in a) for (const f of a.files) local(resolvePath(cwd, f));
    }
  } catch (e) {
    return `Refused in confined mode: ${(e as Error).message}`;
  }
}
