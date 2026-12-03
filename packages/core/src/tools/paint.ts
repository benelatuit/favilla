import { reviewPage, proofPage, pixelReviewPage, cutSheet, lookPage, TRIM_PAGE, type PaintLoupe, type PaintReviewMeta, type SpriteSheetMeta } from './paint-review';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import type { ImagePart } from '../types';
import { assetsDir, displayPath, resolvePath } from '../util/paths';
import { loadPaintEngineForDoc } from './paint-engine';
import { scratchDir } from '../prompt/system';
import type { ToolContext, ToolDef, ToolOutput } from './types';
import { imageSize } from './image';

export interface PaintLayerPatch {
  name?: string;
  layer?: string;
  below?: string;
  items?: string | unknown[];
  mode?: 'add' | 'replace';
  blend?: string;
  opacity?: number;
  clip?: string;
  script?: string;
  cel?: boolean | string | Record<string, unknown>;
  lightWrap?: boolean | number;
  defocus?: number;
}

export interface PaintInput {
  /** Which canvas to work on ("main" when omitted). Lives outside the project. */
  canvas?: string;
  /** A whole document (YAML or JSON): starts the canvas over with it. */
  doc?: string;
  /** Batch-create or update multiple layers in a single render pass: array (or YAML/JSON list) of {name, below, mode, blend, opacity, clip, items, script, cel, lightWrap, defocus}. */
  layers?: string | PaintLayerPatch[];
  /** The layer `items` go on; made on top when it is new. */
  layer?: string;
  /** Place this layer immediately below another named layer. */
  below?: string;
  /** New items for `layer` (a YAML or JSON list, or the list itself). */
  items?: string | unknown[];
  /** add (default): after the layer's items. replace: instead of them. */
  mode?: 'add' | 'replace';
  /** The layer's blend, opacity and clip, when they are given. */
  blend?: string;
  opacity?: number;
  clip?: string;
  /** JS generator code receiving Studio `s` (cam3d, billow, knife, smudge, stroke, fill, mist, rays, cel, layer). */
  script?: string;
  /** Anime cel pass on the layer: true or {light, shadow, rim, rimWidth, trace, transmit}. */
  cel?: boolean | string | Record<string, unknown>;
  /** Optical backlight rim-wrap (0..1 or true): bleeds bright underlying backdrop color softly onto silhouette edges. */
  lightWrap?: boolean | number;
  /** Optical depth-of-field blur radius in px for out-of-focus foreground/background planes. */
  defocus?: number;
  /** Picture settings to change (YAML, JSON or an object): size, paper, background, seed, tile, adjust, symbols, script. */
  set?: string | Record<string, unknown>;
  /** Layers by name, or items by number ("#12"), to take out. */
  remove?: string[];
  /** Go back this many changes. */
  undo?: number;
  /** Roll back in one step to the highest-scoring rendered pass ("best") recorded on this canvas. */
  restore?: 'best';
  /** Where the picture goes; kept for later calls. Without it the picture stays beside the canvas, outside the project. */
  out?: string;
  /** A part of the picture to see enlarged: [x, y, width, height]. */
  look?: number[];
  /** Include the 50 px coordinate grid & optical critique sidebar (squint, mirror, auto 2x focal/contact loupes; default true). */
  grid?: boolean;
  /** Attach a 4-panel Optical Proof Sheet (3-value squint, horizontal mirror, auto 2x focal & contact/detail loupes) to sharpen visual self-critique. */
  inspect?: boolean;
  /** Attach the rendered picture to the reply (default true). */
  observe?: boolean;
  /** A document file of the project, painted as it is (written first when doc is given). */
  path?: string;
  /** A picture file to cut out of its ground in one call, with no canvas or document: written to `out`. */
  cut?: string;
  /** With cut: the ground to take away, "auto" (the colour its border shares, the default) or a colour. */
  key?: string;
  tolerance?: number;
  soft?: number;
  /** With cut: false also takes the key out of holes inside the subject. */
  flood?: boolean;
  /** With cut: crop to what is left, with a margin of two pixels. */
  trim?: boolean;
  /** With cut: fit what is left into [width, height], centred on a clear ground (an icon, a favicon). */
  size?: number[];
  /** Crisp pixel-art mode (nearest-neighbor, no AA, zero-margin trim on cut). */
  pixel?: boolean;
  /** Integer nearest-neighbor export scale for pixel art (1..16; e.g. paint at 32×32, export 4× as 128×128). */
  scale?: number;
}

interface CleanSnapshot {
  pass: number;
  doc: PaintDoc;
  markPct: number;
  pureBlackPct: number;
}

interface PaintCalibration {
  bounds: {
    maxPureBlackPct: number;
    catastrophicBlackPct: number;
    maxNeonChromaPct: number;
    maxSolidStraightPct: number;
    minSolidBrush: number;
  };
}

let cachedCalibration: PaintCalibration | null = null;
function loadCalibration(): PaintCalibration {
  if (cachedCalibration) return cachedCalibration;
  const calPath = path.join(assetsDir(), 'paint', 'calibration.json');
  cachedCalibration = JSON.parse(fs.readFileSync(calPath, 'utf8')) as PaintCalibration;
  return cachedCalibration;
}

/** What Favilla keeps of a canvas: the document, the changes it can go back through, and where the picture goes. */
interface CanvasState {
  doc: PaintDoc;
  history: PaintDoc[];
  out?: string;
  nextId: number;
  passCount?: number;
  best?: CleanSnapshot;
}
const HISTORY = 20;

const err = (content: string): ToolOutput => ({ content, isError: true });
const MAX_SIDE = 4096;
const MAX_PIXELS = 12_000_000;
const MAX_IMAGE = 25 * 1024 * 1024;
const MIME: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp' };

interface PaintLayer {
  name?: string;
  blend?: string;
  opacity?: number;
  clip?: string;
  script?: string;
  cel?: boolean | Record<string, unknown>;
  lightWrap?: boolean | number;
  defocus?: number;
  adjust?: unknown;
  crisp?: boolean;
  items?: Record<string, unknown>[];
}

interface PaintDoc {
  size?: [number, number];
  tile?: boolean;
  layers?: PaintLayer[];
  [k: string]: unknown;
}

const canvasFile = (cwd: string, name: string) => path.join(scratchDir(cwd), 'paint', `${name}.json`);

// Browser-owned, serializable rig snapshots; the host only transports them with their bitmap.
interface AnatomyMetadata { measures: { head?: number; hand?: number }; alerts: string[] }
type RigSnapshots = Record<string, Record<string, unknown>>;
interface CachedLayerSlot {
  ownSig: string;
  belowPrefixSig: string;
  png: string;
  pins?: Record<string, [number, number]>;
  rigs?: RigSnapshots;
  anatomy?: AnatomyMetadata;
}

interface CanvasRenderCache {
  size: [number, number];
  slots: CachedLayerSlot[];
  lastGoodByName: Map<string, string>;
}

const MAX_RENDER_CACHES = 24;
const RENDER_CACHE = new Map<string, CanvasRenderCache>();

function hashSig(value: unknown): string {
  return crypto.createHash('sha1').update(JSON.stringify(value)).digest('hex');
}

function layerReadsBelow(layer: PaintLayer): boolean {
  for (const it of layer.items ?? []) {
    if (!it || typeof it !== 'object') continue;
    if (it.water || it.rays || it.projectLight || it.dapple || it.autoTrace) return true;
  }
  const sc = typeof layer.script === 'string' ? layer.script : '';
  if (sc && /\b(?:water|rays|projectLight|dapple|castLight|umbrella|cam3d|relight|cel|autoTrace|smudge|rig|pins|figure|bust)\b|\.layer\s*\(/.test(sc)) {
    return true;
  }
  return false;
}

interface LayerCachePlan {
  size: [number, number];
  planned: { ownSig: string; belowPrefixSig: string; name?: string; memKey: string; fbKey: string | null }[];
  hitByIndex: Record<number, string>;
  pinsByIndex: Record<number, Record<string, [number, number]>>;
  rigsByIndex: Record<number, RigSnapshots>;
  anatomyByIndex: Record<number, AnatomyMetadata>;
  fallbackByName: Record<string, string>;
}

function planLayerCache(cacheKey: string, doc: PaintDoc, size: [number, number]): LayerCachePlan {
  const prev = cacheKey ? RENDER_CACHE.get(cacheKey) : undefined;
  const sameSize = !!prev && prev.size[0] === size[0] && prev.size[1] === size[1];
  const baseSig = hashSig([
    size,
    doc.seed ?? 1,
    !!doc.tile,
    doc.background ?? null,
    doc.paper ?? null,
    doc.pixel ?? null,
    doc.shapes ?? null,
    doc.symbols ?? null,
    doc.script ?? null,
  ]);
  const hitByIndex: Record<number, string> = {};
  const pinsByIndex: Record<number, Record<string, [number, number]>> = {};
  const rigsByIndex: Record<number, RigSnapshots> = {};
  const anatomyByIndex: Record<number, AnatomyMetadata> = {};
  const fallbackByName: Record<string, string> = {};
  if (sameSize && prev) {
    for (const [nm, png] of prev.lastGoodByName.entries()) fallbackByName[nm] = png;
  }
  const planned: { ownSig: string; belowPrefixSig: string; name?: string; memKey: string; fbKey: string | null }[] = [];
  let curPrefix = baseSig;
  for (const [li, layer] of (doc.layers ?? []).entries()) {
    const ownSig = hashSig([baseSig, li, layer.name ?? null, layer.items ?? [], layer.script ?? null]);
    const belowPrefixSig = curPrefix;
    const readsBelow = layerReadsBelow(layer);
    const memKey = cacheKey ? (readsBelow ? `${cacheKey}:${ownSig}@${belowPrefixSig}` : `${cacheKey}:${ownSig}`) : '';
    const fbKey = cacheKey && layer.name ? `${cacheKey}:fb:${layer.name}` : null;
    if (sameSize && prev) {
      const hit = prev.slots.find((s) => s.ownSig === ownSig && (!readsBelow || s.belowPrefixSig === belowPrefixSig));
      if (hit) {
        hitByIndex[li] = hit.png;
        if (hit.pins) pinsByIndex[li] = hit.pins;
        if (hit.rigs) rigsByIndex[li] = hit.rigs;
        if (hit.anatomy) anatomyByIndex[li] = hit.anatomy;
      }
    }
    planned.push({ ownSig, belowPrefixSig, name: layer.name, memKey, fbKey });
    curPrefix = hashSig([
      curPrefix,
      ownSig,
      layer.blend ?? 'normal',
      layer.opacity ?? 1,
      layer.clip ?? null,
      layer.cel ?? null,
      layer.lightWrap ?? null,
      layer.defocus ?? 0,
      layer.adjust ?? null,
      !!layer.crisp,
    ]);
  }
  return { size, planned, hitByIndex, pinsByIndex, rigsByIndex, anatomyByIndex, fallbackByName };
}

function commitLayerCache(
  cacheKey: string,
  plan: LayerCachePlan,
  renderedLayers: Record<string, string> | undefined,
  renderedPins: Record<string, Record<string, [number, number]>> | undefined,
  renderedRigs: Record<number, RigSnapshots> | undefined,
  renderedAnatomy: Record<number, AnatomyMetadata> | undefined,
  erroredIndices: Set<number>,
): void {
  if (!cacheKey) return;
  const prev = RENDER_CACHE.get(cacheKey);
  const sameSize = !!prev && prev.size[0] === plan.size[0] && prev.size[1] === plan.size[1];
  const lastGoodByName = sameSize && prev ? new Map(prev.lastGoodByName) : new Map<string, string>();
  const nextSlots: CachedLayerSlot[] = [];
  for (let li = 0; li < plan.planned.length; li++) {
    if (erroredIndices.has(li)) continue;
    const p = plan.planned[li];
    const png = renderedLayers?.[li] ?? plan.hitByIndex[li];
    if (!png) continue;
    const pins = renderedPins?.[li] ?? plan.pinsByIndex[li];
    nextSlots.push({ ownSig: p.ownSig, belowPrefixSig: p.belowPrefixSig, png, pins,
      rigs: renderedRigs?.[li] ?? plan.rigsByIndex[li], anatomy: renderedAnatomy?.[li] ?? plan.anatomyByIndex[li] });
    if (p.name) lastGoodByName.set(p.name, png);
  }
  if (RENDER_CACHE.has(cacheKey)) RENDER_CACHE.delete(cacheKey);
  RENDER_CACHE.set(cacheKey, { size: plan.size, slots: nextSlots, lastGoodByName });
  while (RENDER_CACHE.size > MAX_RENDER_CACHES) {
    const oldest = RENDER_CACHE.keys().next().value;
    if (oldest === undefined) break;
    RENDER_CACHE.delete(oldest);
  }
}

function loadCanvas(file: string): CanvasState | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as CanvasState;
  } catch {
    return null;
  }
}

/** YAML or JSON text, or the value itself when a model passed it unquoted. */
function parsed<T>(v: string | T): T {
  return typeof v === 'string' ? (parseYaml(v) as T) : v;
}

/** Numbers for the items that lack one, so a later call can take one out by "#n". */
function numberItems(items: Record<string, unknown>[], state: CanvasState): { first: number; last: number } {
  const first = state.nextId;
  for (const it of items) {
    if (it && typeof it === 'object' && it.id === undefined) it.id = state.nextId++;
  }
  return { first, last: state.nextId - 1 };
}

/** The change a call asks for, made on the canvas; a message when it cannot be. */
function change(input: PaintInput, state: CanvasState | null): { state: CanvasState; added?: string } | { error: string } {
  const was = state ? (JSON.parse(JSON.stringify(state.doc)) as PaintDoc) : null;
  let next: CanvasState = state ?? { doc: {}, history: [], nextId: 1 };
  let touched = false;
  let added: string | undefined;
  if (input.below !== undefined && (!input.layer || !input.below || input.below === input.layer || input.undo || input.restore))
    return { error: 'below needs a layer and a different named layer above it.' };
  if (input.restore === 'best' || input.restore === 'clean') {
    if (!state?.best?.doc) return { error: 'No clean pass has been recorded on this canvas yet.' };
    const hist = was ? [...state.history, was].slice(-HISTORY) : state.history;
    next = {
      ...state,
      doc: JSON.parse(JSON.stringify(state.best.doc)) as PaintDoc,
      history: hist,
    };
    return { state: next, added: `restored clean pass #${state.best.pass}` };
  }
  if (input.undo) {
    if (!state?.history.length) return { error: 'There is nothing to go back to on this canvas.' };
    const steps = Math.min(Math.max(1, Math.round(input.undo)), state.history.length);
    next = { ...state, doc: state.history[state.history.length - steps], history: state.history.slice(0, -steps) };
    return { state: next };
  }
  try {
    if (input.doc !== undefined) {
      const doc = parsed<PaintDoc>(input.doc);
      if (!doc || typeof doc !== 'object') return { error: 'doc holds no document.' };
      next = { ...next, doc };
      for (const l of doc.layers ?? []) numberItems(l.items ?? [], next);
      touched = true;
    }
    if (input.set !== undefined) {
      const set = parsed<Record<string, unknown>>(input.set);
      if (!set || typeof set !== 'object') return { error: 'set holds no settings.' };
      next = { ...next, doc: { ...next.doc, ...set } };
      touched = true;
    }
    if (input.remove?.length) {
      const doc = next.doc;
      for (const what of input.remove) {
        const id = /^#(\d+)$/.exec(what)?.[1];
        if (id) {
          let hit = false;
          for (const l of doc.layers ?? []) {
            const left = (l.items ?? []).filter((it) => String(it.id) !== id);
            if (left.length !== (l.items ?? []).length) hit = true;
            l.items = left;
          }
          if (!hit) return { error: `No item ${what} on this canvas.` };
        } else {
          const left = (doc.layers ?? []).filter((l) => l.name !== what);
          if (left.length === (doc.layers ?? []).length) {
            const stroke = /^\d+$/.test(what) && left.some(l => l.items?.some(it => String(it.id) === what));
            const hint = stroke ? ` To remove the stroke, prefix its number with #: use "#${what}".` : '';
            return { error: `No layer "${what}" on this canvas; it has ${left.map(l => l.name ?? '(unnamed)').join(', ') || 'none'}.${hint}` };
          }
          doc.layers = left;
        }
      }
      touched = true;
    }
    const patches: PaintLayerPatch[] = [];
    if (input.layers !== undefined) {
      const rawPatches = typeof input.layers === 'string' ? parsed<PaintLayerPatch[]>(input.layers) : input.layers;
      if (!Array.isArray(rawPatches)) return { error: 'layers must be a list of layer patches ({name, script, items, mode, ...}).' };
      patches.push(...rawPatches);
    }
    if (input.layer !== undefined || input.items !== undefined || input.script !== undefined || input.cel !== undefined || input.lightWrap !== undefined || input.defocus !== undefined) {
      patches.push({
        name: input.layer,
        below: input.below,
        items: input.items,
        mode: input.mode,
        blend: input.blend,
        opacity: input.opacity,
        clip: input.clip,
        script: input.script,
        cel: input.cel,
        lightWrap: input.lightWrap,
        defocus: input.defocus,
      });
    }
    if (patches.length > 0) {
      const doc = next.doc;
      doc.layers ??= [];
      const summaries: string[] = [];
      for (const patch of patches) {
        if (!patch || typeof patch !== 'object') return { error: 'Each entry in layers must be an object with name/layer and script/items/settings.' };
        const name = String(patch.name ?? patch.layer ?? 'main');
        let layer = doc.layers.find((l) => l.name === name);
        if (!layer) {
          layer = { name, items: [] };
          doc.layers.push(layer);
        }
        if (patch.below !== undefined) {
          const above = doc.layers.find((l) => l.name === patch.below);
          if (!above) return { error: `No layer "${patch.below}" to place "${name}" below.` };
          doc.layers.splice(doc.layers.indexOf(layer), 1);
          doc.layers.splice(doc.layers.indexOf(above), 0, layer);
        }
        if (patch.blend !== undefined) layer.blend = patch.blend;
        if (patch.opacity !== undefined) layer.opacity = patch.opacity;
        if (patch.clip !== undefined) layer.clip = patch.clip;
        if (patch.script !== undefined) layer.script = patch.script;
        if (patch.cel !== undefined) layer.cel = typeof patch.cel === 'string' ? parsed<Record<string, unknown> | boolean>(patch.cel) : patch.cel;
        if (patch.lightWrap !== undefined) layer.lightWrap = patch.lightWrap;
        if (patch.defocus !== undefined) layer.defocus = patch.defocus;
        const items = patch.items === undefined ? [] : parsed<Record<string, unknown>[]>(patch.items as string | Record<string, unknown>[]);
        if (!Array.isArray(items)) return { error: 'items is a list of items.' };
        if (patch.mode === 'replace') layer.items = [];
        const { first, last } = numberItems(items, next);
        layer.items = [...(layer.items ?? []), ...items];
        if (items.length) summaries.push(`${items.length} on layer ${name}${last >= first ? ` (#${first}-#${last})` : ''}`);
        else if (patch.script !== undefined) summaries.push(`script on layer ${name}`);
        else summaries.push(`updated layer ${name}`);
      }
      added = summaries.length <= 2 ? summaries.join(', ') : `${summaries.length} layers (${summaries.map((s) => s.replace(/^(script|updated) on layer /, '')).join(', ')})`;
      touched = true;
    }
  } catch (e) {
    return { error: `That does not read as YAML or JSON: ${(e as Error).message.split('\n')[0]}` };
  }
  if (touched && was) next = { ...next, history: [...next.history, was].slice(-HISTORY) };
  return { state: next, added };
}

/** Pictures the model can see: only when it takes images. */
function shown(ctx: ToolContext, images: ImagePart[]): ImagePart[] | undefined {
  return ctx.model.vision && images.length ? images : undefined;
}

export const paintTool: ToolDef<PaintInput> = {
  kind: 'draw',
  readOnly: false,
  title: (i, cwd) => `Paint ${i.path ? displayPath(cwd, resolvePath(cwd, i.path)) : (i.canvas ?? 'painting')}`,
  async execute(input, ctx) {
    let doc: PaintDoc;
    let base = ctx.cwd;
    let outAbs: string;
    let label: string;
    let summary = '';
    let cutting = false;
    let canvasStateFile = '';
    let canvasName = 'painting';
    let prevCanvasState: CanvasState | null = null;
    let changedState: CanvasState | null = null;
    const prevNamedLayers = new Map<string, PaintLayer>();
    if (input.cut) {
      // One call takes a picture's ground away: no canvas is kept, and nothing lands in the project but the cutout,
      // where out says (beside the canvases otherwise). Models without it wrote scripts of their own to do this.
      const src = resolvePath(ctx.cwd, input.cut);
      const shownSrc = displayPath(ctx.cwd, src);
      if (!MIME[path.extname(src).toLowerCase()]) return err(`${shownSrc}: a picture to cut out is a PNG, JPEG, WebP, GIF or BMP file.`);
      if (!fs.existsSync(src)) return err(`${shownSrc} was not found.`);
      if (fs.statSync(src).size > MAX_IMAGE) return err(`${shownSrc} is over ${MAX_IMAGE / 1024 / 1024} MB.`);
      const dims = imageSize(fs.readFileSync(src));
      if (!dims) return err(`${shownSrc}: its size could not be read.`);
      const item: Record<string, unknown> = { image: src, fit: 'stretch', key: input.key ?? 'auto' };
      if (input.tolerance !== undefined) item.tolerance = input.tolerance;
      if (input.soft !== undefined) item.soft = input.soft;
      if (input.flood !== undefined) item.flood = input.flood;
      doc = { size: [dims.width, dims.height], paper: { type: 'none' }, layers: [{ name: 'cut', items: [item] }] };
      outAbs = input.out ? resolvePath(ctx.cwd, input.out) : path.join(scratchDir(ctx.cwd), 'paint', `${path.basename(src).replace(/\.\w+$/, '')}-cut.png`);
      label = `the ground out of ${shownSrc}`;
      cutting = true;
    } else if (input.path) {
      // A document file of the project.
      const abs = resolvePath(ctx.cwd, input.path);
      const shownPath = displayPath(ctx.cwd, abs);
      if (!/\.(ya?ml|json)$/i.test(abs)) return err(`${shownPath}: a painting is a .paint.yaml (or .yaml, .json) document.`);
      if (input.doc !== undefined) {
        const why = fs.existsSync(abs) ? (ctx.mayChange?.(abs) ?? ctx.files.checkEditable(abs)) : undefined;
        if (why) return err(`${shownPath} already exists. ${why}`);
        ctx.checkpoints.capture(ctx.turn, abs);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, input.doc);
        ctx.files.recordWrite(abs);
      }
      if (!fs.existsSync(abs)) return err(`${shownPath} does not exist; give doc to write it.`);
      try {
        doc = parseYaml(fs.readFileSync(abs, 'utf8')) as PaintDoc;
      } catch (e) {
        return err(`${shownPath} does not read as YAML or JSON: ${(e as Error).message.split('\n')[0]}`);
      }
      if (!doc || typeof doc !== 'object') return err(`${shownPath} holds no document.`);
      base = path.dirname(abs);
      outAbs = resolvePath(ctx.cwd, input.out ?? abs.replace(/(\.paint)?\.(ya?ml|json)$/i, '.png'));
      label = shownPath;
    } else {
      // A canvas Favilla keeps: nothing lands in the project but the picture, and only where `out` says.
      const name = (input.canvas ?? 'painting').trim().replace(/[^\p{L}\p{N}_-]+/gu, '-') || 'painting';
      canvasName = name;
      const file = canvasFile(ctx.cwd, name);
      canvasStateFile = file;
      const state = loadCanvas(file);
      prevCanvasState = state;
      for (const prevL of state?.doc.layers ?? []) {
        if (prevL.name) prevNamedLayers.set(prevL.name, structuredClone(prevL));
      }
      const r = change(input, state);
      if ('error' in r) return err(r.error);
      changedState = r.state;
      doc = r.state.doc;
      if (!doc.size && !doc.layers && !doc.script) return err(`The canvas "${name}" is empty: start it with doc, or with set (size, paper) and items or script on a layer.`);
      if (input.out) r.state.out = input.out;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(r.state));
      outAbs = r.state.out ? resolvePath(ctx.cwd, r.state.out) : file.replace(/\.json$/, '.png');
      label = `canvas ${name}`;
      const layers = (doc.layers ?? []).map((l) => `${l.name ?? '(unnamed)'} ${(l.items ?? []).length}`).join(', ');
      summary = ` Layers: ${layers || 'none'}.${r.added ? ` Added ${r.added}.` : ''}`;
    }
    const [w, h] = Array.isArray(doc.size)
      ? doc.size.map(Number)
      : !cutting && input.size?.length === 2
        ? input.size.map(Number)
        : [1024, 768];
    if (!(w >= 8 && h >= 8 && w <= MAX_SIDE && h <= MAX_SIDE && w * h <= MAX_PIXELS)) return err(`A painting of ${w}×${h} is outside 8 to ${MAX_SIDE} pixels a side or ${MAX_PIXELS / 1e6} million pixels.`);
    const size: [number, number] = [Math.round(w), Math.round(h)];
    // Pictures to paint over or retouch go into the page as data: the page cannot read files.
    const send: PaintDoc = { ...doc, size, layers: (doc.layers ?? []).map((l) => ({ ...l, items: [...(l.items ?? [])] })) };
    if (!cutting && (input.pixel || (input.scale && input.scale > 1))) {
      const basePx = send.pixel && typeof send.pixel === 'object' ? (send.pixel as Record<string, unknown>) : {};
      send.pixel = { ...basePx, ...(input.scale ? { scale: Math.max(1, Math.min(16, Math.round(input.scale))) } : {}) };
    }
    const isPixelMode = Boolean(send.pixel) || Boolean(input.pixel);
    for (const layer of send.layers ?? []) {
      for (const [i, item] of (layer.items ?? []).entries()) {
        if (typeof item.image !== 'string') continue;
        const file = path.resolve(base, item.image);
        const mime = MIME[path.extname(file).toLowerCase()];
        if (!mime) return err(`${item.image}: a picture to paint with is a PNG, JPEG, WebP, GIF or BMP file.`);
        if (!fs.existsSync(file)) return err(`${item.image} was not found (looked at ${displayPath(ctx.cwd, file)}).`);
        if (fs.statSync(file).size > MAX_IMAGE) return err(`${item.image} is over ${MAX_IMAGE / 1024 / 1024} MB.`);
        layer.items![i] = { ...item, src: `data:${mime};base64,${fs.readFileSync(file).toString('base64')}` };
      }
    }
    const browser = ctx.browser?.();
    if (!browser) return err('Painting needs Chrome, Chromium or Edge, and none was found (Settings > Tools sets its path).');
    const page = `<!doctype html><html><head><meta charset="utf-8"></head><body><script>${loadPaintEngineForDoc(JSON.stringify(doc), { pixel: isPixelMode, cut: cutting })}</script></body></html>`;
    interface PaintStats {
      markPct: number;
      markBox: [number, number, number, number] | null;
      lumMean: number;
      lumRange: [number, number];
      tones?: [number, number, number];
      blackHolePct?: number;
      hiSatPct?: number;
      craft?: {
        dynL: number;
        solidBrush: number;
        solidChroma: number;
        solidCoverage: number;
        inkN: number;
        inkHue: number;
        inkRatio: number;
        focus25: number;
        microIntricacy: number;
        solidStraightPct: number;
        pureBlackPct: number;
        neonChromaPct: number;
      } | null;
      lightAlerts?: { name: string; layerLum: number; bgLum: number }[];
      anatomyAlerts?: string[];
      contourAlerts?: { name: string; mergePct: number; deltaLum: number }[];
      flatLayers?: { name: string; microDetail: number }[];
      loupes?: PaintLoupe[];
      pixel?: { width: number; height: number; uniqueColors: number; transparentPct: number; scale: number; palette?: string | null } | null;
      layers?: { name: string; box: [number, number, number, number]; cov?: number }[];
      grid: [number, number][];
      seam: { x: number; innerX: number; y: number; innerY: number } | null;
    }
    interface LayerScriptError {
      layer: string;
      index: number;
      message: string;
      restored?: boolean;
    }
    const cacheKey = cutting ? '' : (canvasStateFile || (input.path ? resolvePath(ctx.cwd, input.path) : outAbs));
    const cachePlan = planLayerCache(cacheKey, send, size);
    const cacheArg = cacheKey
      ? {
          useMem: true,
          memKeys: cachePlan.planned.map((p) => p.memKey),
          fbKeys: cachePlan.planned.map((p) => p.fbKey),
          ...(Object.keys(cachePlan.hitByIndex).length ? { hitByIndex: cachePlan.hitByIndex } : {}),
          ...(Object.keys(cachePlan.rigsByIndex).length ? { rigsByIndex: cachePlan.rigsByIndex } : {}),
          ...(Object.keys(cachePlan.anatomyByIndex).length ? { anatomyByIndex: cachePlan.anatomyByIndex } : {}),
          ...(Object.keys(cachePlan.pinsByIndex).length ? { pinsByIndex: cachePlan.pinsByIndex } : {}),
          ...(Object.keys(cachePlan.fallbackByName).length ? { fallbackByName: cachePlan.fallbackByName } : {}),
        }
      : null;
    let painted: {
      png?: string;
      nativePng?: string;
      squint?: string | null;
      notes?: string[];
      layerErrors?: LayerScriptError[];
      renderedLayers?: Record<string, string>;
      renderedRigs?: Record<number, RigSnapshots>;
      renderedAnatomy?: Record<number, AnatomyMetadata>;
      renderedPins?: Record<string, Record<string, [number, number]>>;
      pins?: Record<string, [number, number]>;
      cachedCount?: number;
      size?: [number, number];
      nativeSize?: [number, number];
      pixelScale?: number;
      spriteSheet?: SpriteSheetMeta | null;
      error?: string;
      stats?: PaintStats;
      cutKey?: [number, number, number] | null;
    } | undefined;
    try {
      const run = await browser.paint(page, {
        width: 32,
        height: 32,
        warmKey: 'paint-engine',
        skipShot: true,
        probe: `window.__paint(${JSON.stringify(send)}, ${JSON.stringify(cacheArg)}).catch((e) => ({ error: String((e && e.stack) || e) }))`,
      });
      painted = run.probe as typeof painted;
    } catch (e) {
      return err(`Painting ${label} failed: ${(e as Error).message}`);
    }
    if (!painted?.png) return err(`Painting ${label} failed: ${(painted?.error ?? 'no picture came back').slice(0, 600)}`);
    const erroredIndices = new Set<number>((painted.layerErrors ?? []).map((e) => e.index));
    commitLayerCache(cacheKey, cachePlan, painted.renderedLayers, painted.renderedPins, painted.renderedRigs, painted.renderedAnatomy, erroredIndices);
    let errorBanner = '';
    if (painted.layerErrors?.length) {
      // Roll back broken layer script edits on persistent canvases so an errored edit never wipes out the layer on disk!
      if (canvasStateFile && changedState && Array.isArray(changedState.doc.layers)) {
        let rolledBack = false;
        for (const le of painted.layerErrors) {
          const prevGood = prevNamedLayers.get(le.layer);
          if (prevGood && le.index >= 0 && le.index < changedState.doc.layers.length) {
            changedState.doc.layers[le.index] = prevGood;
            rolledBack = true;
          }
        }
        if (rolledBack) {
          fs.writeFileSync(canvasStateFile, JSON.stringify(changedState));
        }
      }
      const details = painted.layerErrors
        .map((le) => `"${le.layer}": ${le.message}${le.restored ? ' (kept previous layer render)' : ''}`)
        .join('; ');
      errorBanner = `LAYER SCRIPT ERROR — ${details}. Fix the broken layer script and re-run paint.\n`;
    }
    if ((painted.cachedCount ?? 0) > 0 && (send.layers?.length ?? 0) > 1) {
      summary += ` Reused ${painted.cachedCount}/${send.layers!.length} unchanged layer${painted.cachedCount === 1 ? '' : 's'}.`;
    }
    let png = Buffer.from(painted.png.slice(painted.png.indexOf(',') + 1), 'base64');
    let trimmed = '', fitted = '';
    let cutStats: { opaque: number; clear: number; box: number[] | null; corners: number; fringe?: number; uncut?: number } | undefined;
    if (cutting) {
      const requested = input.size?.length === 2 ? input.size.map(n => Math.round(Number(n))) : null;
      const needFit = requested?.every(n => n >= 8 && n <= MAX_SIDE) ? requested : null;
      if (requested && !needFit) fitted = ` size is 8 to ${MAX_SIDE} pixels a side; the cutout keeps its own size.`;
      const options = { needTrim: !!input.trim, trimMargin: isPixelMode ? 0 : 2, needFit, pixelated: isPixelMode, key: painted.cutKey ?? null };
      try {
        const run = await browser.paint(TRIM_PAGE, { width: 32, height: 32, skipShot: true, probe: `window.__cutAnalyze(${JSON.stringify(painted.png)}, ${JSON.stringify(options)})` });
        const got = run.probe as { png?: string; box?: number[]; stats: NonNullable<typeof cutStats> };
        cutStats = got.stats;
        if (got.png) png = Buffer.from(got.png.slice(got.png.indexOf(',') + 1), 'base64');
        if (input.trim) trimmed = got.box ? ` Trimmed to ${got.box[2]}×${got.box[3]} from ${size[0]}×${size[1]} (at ${got.box[0]}, ${got.box[1]}).` : ' Nothing was left to trim to: the whole picture was taken as ground; try a lower tolerance or another key.';
        if (needFit) fitted = ` Fitted into ${needFit[0]}×${needFit[1]}, centred on a clear ground.`;
      } catch {
        if (input.trim) trimmed = ' The trim failed; the cutout is untrimmed.';
        if (needFit) fitted = ' The fit failed; the cutout keeps its own size.';
      }
    }
    const shownSize = imageSize(png) ?? { width: size[0], height: size[1] };
    const outShown = displayPath(ctx.cwd, outAbs);
    ctx.checkpoints.capture(ctx.turn, outAbs);
    fs.mkdirSync(path.dirname(outAbs), { recursive: true });
    fs.writeFileSync(outAbs, png);
    ctx.files.recordWrite(outAbs);
    let atlasNote = '';
    if (!cutting && painted.spriteSheet?.frames?.length) {
      const atlasAbs = outAbs.replace(/\.[^.]+$/, '') + '.json';
      ctx.checkpoints.capture(ctx.turn, atlasAbs);
      fs.writeFileSync(atlasAbs, JSON.stringify({ image: path.basename(outAbs), ...painted.spriteSheet }, null, 2));
      ctx.files.recordWrite(atlasAbs);
      const animNames = Object.keys(painted.spriteSheet.animations ?? {});
      atlasNote = ` Spritesheet atlas: ${displayPath(ctx.cwd, atlasAbs)} (${painted.spriteSheet.frames.length} frames${animNames.length ? `, anims: ${animNames.join(', ')}` : ''}).`;
    }
    const observe = input.observe !== false;
    const inspectOnly = !!input.inspect && !cutting && input.doc === undefined && input.layer === undefined && input.items === undefined && input.script === undefined && input.set === undefined && !input.remove?.length && !input.undo && !input.restore && input.cel === undefined && input.defocus === undefined;
    const showSheet = observe && !inspectOnly && (cutting || !!doc.tile || input.grid !== false);
    const picture: ImagePart = { type: 'image', mediaType: 'image/png', data: png.toString('base64'), name: path.basename(outAbs) };
    const images: ImagePart[] = observe && !inspectOnly ? [picture] : [];
    const url = `data:image/png;base64,${picture.data}`;
    let looked = '';
    const reviewMeta: PaintReviewMeta = {
      tones: painted.stats?.tones,
      hiSatPct: painted.stats?.hiSatPct,
      blackHolePct: painted.stats?.blackHolePct,
      loupes: painted.stats?.loupes,
    };
    if (ctx.model.vision && (observe || input.inspect || input.look?.length === 4)) {
      if (input.inspect && !cutting && !doc.tile) {
        try {
          const proof = proofPage(url, shownSize.width, shownSize.height, painted.squint, reviewMeta);
          const shot = await browser.paint(proof.html, { width: proof.width, height: proof.height });
          images.push({ type: 'image', mediaType: 'image/png', data: shot.png.toString('base64'), name: `${path.basename(outAbs)} proof` });
          looked += ' The 4-panel Optical Proof Sheet (3-value squint, horizontal mirror, auto 2x focal & contact/detail loupes) is attached.';
        } catch {
          // Proof sheet fallback omitted on render error.
        }
      } else if (showSheet) {
        try {
          const sheet = cutting
            ? cutSheet(url, shownSize.width, shownSize.height, isPixelMode)
            : isPixelMode
              ? pixelReviewPage(painted.nativePng ?? url, painted.nativeSize?.[0] ?? size[0], painted.nativeSize?.[1] ?? size[1], !!doc.tile, painted.stats?.pixel, painted.spriteSheet)
              : reviewPage(url, size[0], size[1], !!doc.tile, painted.squint, reviewMeta);
          const review = await browser.paint(sheet.html, { width: sheet.width, height: sheet.height });
          images.push({ type: 'image', mediaType: 'image/png', data: review.png.toString('base64'), name: `${path.basename(outAbs)} review` });
        } catch {
          // The picture stands without its check sheet.
        }
      }
      if (input.look?.length === 4) {
        try {
          const part = lookPage(url, shownSize.width, shownSize.height, input.look, isPixelMode);
          const shot = await browser.paint(part.html, { width: part.width, height: part.height });
          images.push({ type: 'image', mediaType: 'image/png', data: shot.png.toString('base64'), name: `${path.basename(outAbs)} look` });
          looked += ` The part you asked for is attached too, ${part.zoom.toFixed(1)} times larger.`;
        } catch {
          // The picture stands without the enlarged part.
        }
      }
    }
    const notes = painted.notes?.length ? `\n${painted.notes.join('\n')}` : '';
    if (cutting) {
      const where = input.out ? '' : ' It is beside the canvases, outside the project: give out to put it where the project keeps pictures.';
      // The cutout in numbers, so a model that cannot see it has no need of a script of its own to measure it.
      let measured = '';
      const m = cutStats;
      if (m) {
        const fringeNote = typeof m.fringe === 'number' ? `, ${m.fringe} key-fringe px${m.uncut && m.uncut > 20 ? `, ${m.uncut} interior key px (use flood: false for holes)` : ''}` : '';
        measured = ` Measured: ${Math.round(m.opaque * 100)}% opaque, ${Math.round(m.clear * 100)}% clear, ${m.corners} of 4 corners clear, ${m.box ? `what is left spans ${m.box[2]}×${m.box[3]} at ${m.box[0]}, ${m.box[1]}${fringeNote}` : 'nothing is left'}.`;
      }
      const seenCut = ctx.model.vision ? ` The cutout and a sheet of it on white, on near-black and on a checkerboard are attached: a fringe of the old ground or a hole in the subject shows on one of them. If so, cut again with another tolerance, soft or key.${looked}` : '';
      return {
        content: `Cut ${label} into ${outShown} (${shownSize.width}×${shownSize.height}).${trimmed}${fitted}${measured}${where}${seenCut}${notes}`,
        images: shown(ctx, images),
        display: { kind: 'file', path: outShown, startLine: 1, lineCount: 0, totalLines: 0, preview: '', image: true, size: [shownSize.width, shownSize.height] },
      };
    }
    const s = painted.stats;
    const blind = !ctx.model.vision && s
      ? (() => {
          const box = s.markBox ? `bbox ${s.markBox[0]},${s.markBox[1]} ${s.markBox[2]}×${s.markBox[3]}` : 'no marks';
          const seam = s.seam ? `, seam ΔRGB ${s.seam.x}/${s.seam.y} vs interior ${s.seam.innerX}/${s.seam.innerY}` : '';
          const tones = s.tones ? `, values dark/mid/light ${s.tones[0]}/${s.tones[1]}/${s.tones[2]}%` : '';
          const lboxes = s.layers?.length ? `\nLayers: ${s.layers.slice(0, 12).map((l) => `${l.name}[${l.box[0]},${l.box[1]} ${l.box[2]}×${l.box[3]}]`).join(' ')}.` : '';
          const cells = ['TL', 'TC', 'TR', 'ML', 'MC', 'MR', 'BL', 'BC', 'BR'].map((n, i) => `${n} ${s.grid[i][0]}/${s.grid[i][1]}`);
          return `\nMeasured: ${s.markPct}% marked (${box}), lum ${s.lumRange[0]}–${s.lumRange[1]}% (mean ${s.lumMean}%)${tones}${seam}.\n3×3 lum%/mark%: ${cells.slice(0, 3).join(' ')} | ${cells.slice(3, 6).join(' ')} | ${cells.slice(6, 9).join(' ')}.${lboxes}`;
        })()
      : '';
    const lightGap = s?.lightAlerts?.length
      ? ` Light-gap note: ${s.lightAlerts.slice(0, 2).map((a) => `layer "${a.name}" mean lum ${a.layerLum}% over ${a.bgLum}% backdrop`).join('; ')} (expected only if self-lit; otherwise unify with cel ambient/rim).`
      : '';
    const flatNote = s?.flatLayers?.length
      ? ` Surface-detail note: ${s.flatLayers.slice(0, 2).map((f) => `layer "${f.name}" reads mostly flat`).join('; ')} (if walls, roofs, ground, or fabrics, add grad/material/mura/dabs or cast overhang shadow).`
      : '';
    const anatomyNote = s?.anatomyAlerts?.length ? ` Anatomy note: ${s.anatomyAlerts.slice(0, 3).join('; ')}.` : '';
    const contourNote = s?.contourAlerts?.length
      ? ` Silhouette-contrast note: ${s.contourAlerts.slice(0, 2).map((a) => `layer "${a.name}" merges into backdrop along ${a.mergePct}% of contour (ΔL ${a.deltaLum}%)`).join('; ')} (add rim/lightWrap or shift backdrop value).`
      : '';
    const pinEntries = painted.pins ? Object.entries(painted.pins) : [];
    const primaryPinRe = /^[^.]+$|\.(head|neck|chest|pelvis|waist|lHand|rHand|lFoot|rFoot|eyeL|eyeR)$/;
    const rankedPins = [
      ...pinEntries.filter(([k]) => !k.includes('.')),
      ...pinEntries.filter(([k]) => k.includes('.') && primaryPinRe.test(k)),
      ...pinEntries.filter(([k]) => k.includes('.') && !primaryPinRe.test(k)),
    ].slice(0, 16);
    const pinsLine = rankedPins.length
      ? ` Pins: ${rankedPins.map(([k, [px, py]]) => `${k}=[${Math.round(px)},${Math.round(py)}]`).join(', ')}.`
      : '';
    const craftNotes: string[] = [];
    const cr = s?.craft;
    let ratchetBanner = '';
    if (cr) {
      const cal = loadCalibration().bounds;
      if (canvasStateFile && changedState && !inspectOnly && input.restore !== 'best' && input.restore !== 'clean') {
        const pass = (prevCanvasState?.passCount ?? 0) + 1;
        const sameDims =
          !prevCanvasState?.best?.doc?.size ||
          (prevCanvasState.best.doc.size[0] === size[0] && prevCanvasState.best.doc.size[1] === size[1]);
        const prevClean = sameDims ? prevCanvasState?.best : undefined;

        // Non-coercive catastrophe guardrail: ONLY triggers on objective exposure blackout, whiteout, or accidental layer wipeout.
        // Atmospheric mist, soft clouds, fog, rain, and low-contrast moods are never treated as regressions.
        const wipedOut = Boolean(prevClean && prevClean.markPct >= 45 && s.markPct <= prevClean.markPct - 32);
        const crushedMud =
          cr.pureBlackPct > cal.catastrophicBlackPct &&
          (!prevClean || cr.pureBlackPct >= prevClean.pureBlackPct + 7);
        const whiteout = s.lumMean >= 94 && s.markPct >= 50 && Boolean(prevClean && prevClean.markPct >= 45);

        if (prevClean && (wipedOut || crushedMud || whiteout)) {
          const what = wipedOut
            ? `coverage dropped ${prevClean.markPct}%->${s.markPct}%`
            : crushedMud
              ? `crushed pure-black mud ${prevClean.pureBlackPct}%->${cr.pureBlackPct}%`
              : `blown-out whiteout (mean luminance ${s.lumMean}%)`;
          ratchetBanner = `⚠ EXPOSURE / WIPEOUT ALERT: ${what} vs clean pass #${prevClean.pass}. Call paint({ canvas: "${canvasName}", restore: "best" }) or undo: 1 if unintended.\n`;
        }

        changedState.passCount = pass;
        if (!painted.layerErrors?.length && !wipedOut && !crushedMud && !whiteout && s.markPct >= 15) {
          changedState.best = {
            pass,
            doc: JSON.parse(JSON.stringify(changedState.doc)) as PaintDoc,
            markPct: s.markPct,
            pureBlackPct: cr.pureBlackPct,
          };
        } else if (prevClean) {
          changedState.best = prevClean;
        }
        fs.writeFileSync(canvasStateFile, JSON.stringify(changedState));
      }

      // Outlier defect hints calibrated strictly from `assets/paint/calibration.json` (P5/P95 of 31 human masterworks)
      // on un-misted solid structural layers (`solidMask`); open sky, clouds, mist, fog, and water are exempt.
      if ((doc.layers?.length ?? 0) >= 2 && s.markPct >= 25) {
        if (cr.pureBlackPct > cal.maxPureBlackPct) {
          craftNotes.push(`crushed pure-black mud ${cr.pureBlackPct}% (lift shadows into tinted indigo/umber #141c2e..#231815)`);
        }
        if (cr.solidCoverage >= 0.14 && cr.solidStraightPct > cal.maxSolidStraightPct) {
          craftNotes.push(`CAD ruler-straight structural edges ${cr.solidStraightPct}% (vary stone/mullion joints or overlap foliage)`);
        }
        if (cr.solidCoverage >= 0.18 && cr.solidBrush < cal.minSolidBrush && cr.solidChroma < 0.85) {
          craftNotes.push(`vector-flat solid surfaces (add mura/bristles, s.dabs, or cel fold planes on foreground forms)`);
        }
        if (cr.neonChromaPct > cal.maxNeonChromaPct) {
          craftNotes.push(`oversaturated neon chroma ${cr.neonChromaPct}% (harmonize vibrant accents toward scene ambient)`);
        }
      }
    }
    const craftLine = craftNotes.length ? ` Craft-check: ${craftNotes.join('; ')}.` : '';
    const pxInfo = s?.pixel;
    const sizeText = pxInfo && pxInfo.scale > 1
      ? `${shownSize.width}×${shownSize.height}, native ${size[0]}×${size[1]} ×${pxInfo.scale}`
      : `${shownSize.width}×${shownSize.height}`;
    const pixelSummary = pxInfo
      ? ` Pixel art: ${pxInfo.uniqueColors} colors, ${pxInfo.transparentPct}% transparent${pxInfo.palette ? `, palette ${pxInfo.palette}` : ''}.${atlasNote}`
      : atlasNote;
    const scope = pxInfo
      ? pixelSummary
      : ctx.model.vision && (observe || input.inspect) && s?.tones
        ? ` Values dark/mid/light ${s.tones[0]}/${s.tones[1]}/${s.tones[2]}%${typeof s.hiSatPct === 'number' ? `, high-chroma ${s.hiSatPct}%` : ''}${(s.blackHolePct ?? 0) >= 8 ? `, crushed-black ${s.blackHolePct}%` : ''}.${craftLine}${lightGap}${contourNote}${anatomyNote}${flatNote}${pinsLine}`
        : `${craftLine}${lightGap}${contourNote}${anatomyNote}${flatNote}${pinsLine}`;
    const seen = ctx.model.vision
      ? pxInfo
        ? observe
          ? ` The picture${showSheet ? ' and zoomed pixelated review sheet (native pixel grid, actual size and mirror/tile preview)' : ''} ${showSheet ? 'are' : 'is'} attached.${scope}${looked}`
          : `${looked}${scope}`
        : inspectOnly
          ? `${looked}${scope} Fix any real defect visible in the squint, mirror flip, or 2x loupes.`
          : observe
            ? ` The picture${showSheet ? ` and critique sheet (50 px grid${doc.tile ? ', and the tile repeated 2×2 to show its seams' : ', 3-value squint, mirror flip, and auto 2x focal/contact loupes'})` : ''} ${showSheet ? 'are' : 'is'} attached.${scope}${looked} Inspect the mirror flip and 2x loupes for floating bases, unlit stickers, accidental dead-center symmetry, or flat walls/roofs lacking overhang shadow or material texture; change only what needs it.`
            : `${looked}${scope}`
      : pxInfo
        ? pixelSummary
        : scope;
    return {
      content: `${errorBanner}${ratchetBanner}Painted ${label} into ${outShown} (${sizeText}).${summary}${seen}${blind}${notes}`,
      images: shown(ctx, images),
      display: { kind: 'file', path: outShown, startLine: 1, lineCount: 0, totalLines: 0, preview: '', image: true, size: [shownSize.width, shownSize.height] },
    };
  },
};
