/**
 * Quiet, monochrome live telemetry for the terminal UI: a hairline context gauge, real token spend (with cache hit
 * share), live streaming / settled TPS, and real dollar cost, laid out as a calm right-aligned rail that yields to
 * active mode badges and key hints on narrow terminals without ever stealing focus or adding hue.
 */
import { estimateTokens, homePath, type Session, type SessionUsage } from '@favilla/core';
import { fmtTokens } from './format';
import { t } from './i18n';
import { clip, clipStart, cols, padEnd } from './text';
import { bold, paint } from './theme';

export interface StatusBarInput {
  model: string;
  effort: string;
  mode: Session['meta']['mode'];
  branch: boolean;
  goal?: { done: number; total: number };
  activeChildren: number;
  activeJobs?: number;
  ctxPct: number;
  ctxTokens?: number;
  ctxWindow?: number;
  compactAt?: number;
  totalInput?: number;
  totalOutput?: number;
  cacheRead?: number;
  tps?: number;
  tpsLive?: boolean;
  cost?: number;
  planWindows: string[];
  cwd: string;
  hint?: string;
  width: number;
}

interface Seg {
  plain: string;
  painted: string;
}

const STREAM_WINDOW_MS = 3000;
const STREAM_WARMUP_MS = 350;
const STREAM_WARMUP_TOKENS = 4;
const STREAM_STALL_MS = 4500;
const STREAM_MAX_TPS = 2500;

/**
 * Real-time output throughput meter for an in-flight streamed reply.
 * Measures from the first non-empty streamed delta (excluding TTFT) over a 3 s sliding window so live TPS stays smooth
 * and truthful while generation runs, then yields cleanly to the provider's exact token count once the request ends.
 */
export class StreamMeter {
  private active = false;
  private firstAt = 0;
  private lastAt = 0;
  private totalTokens = 0;
  private samples: { at: number; tokens: number }[] = [];

  start(): void {
    this.active = true;
    this.firstAt = 0;
    this.lastAt = 0;
    this.totalTokens = 0;
    this.samples = [];
  }

  push(delta: string, now = Date.now()): void {
    if (!this.active || !delta) return;
    const n = estimateTokens(delta);
    if (n <= 0) return;
    if (!this.firstAt) this.firstAt = now;
    this.lastAt = now;
    this.totalTokens += n;
    const prev = this.samples[this.samples.length - 1];
    if (prev && now - prev.at < 80) prev.tokens += n;
    else this.samples.push({ at: now, tokens: n });
    const cutoff = now - STREAM_WINDOW_MS;
    while (this.samples.length > 2 && this.samples[0].at < cutoff) this.samples.shift();
  }

  stop(): void {
    this.active = false;
    this.samples = [];
  }

  reset(): void {
    this.stop();
    this.firstAt = 0;
    this.lastAt = 0;
    this.totalTokens = 0;
  }

  isStreaming(): boolean {
    return this.active;
  }

  /** Estimated live tokens/sec while streaming, or undefined during TTFT warmup / stall / idle. */
  liveTps(now = Date.now()): number | undefined {
    if (!this.active || !this.firstAt || this.totalTokens < STREAM_WARMUP_TOKENS) return undefined;
    if (now - this.lastAt > STREAM_STALL_MS) return undefined;
    const totalElapsed = now - this.firstAt;
    if (totalElapsed < STREAM_WARMUP_MS) return undefined;

    let rate: number;
    if (totalElapsed <= STREAM_WINDOW_MS || this.samples.length < 2) {
      rate = (this.totalTokens / totalElapsed) * 1000;
    } else {
      const cutoff = now - STREAM_WINDOW_MS;
      while (this.samples.length > 2 && this.samples[0].at < cutoff) this.samples.shift();
      const span = Math.max(STREAM_WARMUP_MS, now - this.samples[0].at);
      let winTokens = 0;
      for (const s of this.samples) winTokens += s.tokens;
      rate = (winTokens / span) * 1000;
    }
    if (!Number.isFinite(rate) || rate <= 0 || rate > STREAM_MAX_TPS) return undefined;
    return rate;
  }
}

/** Adaptive USD formatting: four decimals for tiny fractions, three under $1, two at $1 and above. */
export function formatCost(cost: number): string {
  if (cost < 0.01) return `$${cost.toFixed(4)}`;
  if (cost < 1) return `$${cost.toFixed(3)}`;
  return `$${cost.toFixed(2)}`;
}

/** Compact throughput formatting: one decimal under 10 tok/s, whole number above; `~` marks live streaming estimate. */
export function formatTps(tps: number, live = false): string {
  const num = tps < 10 ? tps.toFixed(1) : String(Math.round(tps));
  return `${live ? '~' : ''}${num} t/s`;
}

/**
 * Hairline context meter using Box Drawings glyphs (`━`, half-step `╸`, empty `─`) for 2x sub-cell precision without
 * heavy block bulk. Stays quiet in `muted`/`faint`, steps up to `ink` near 70%, and uses bold (`brass`) only at >= 85%
 * or once the compaction threshold is reached.
 */
export function formatContextGauge(pct: number, cells: number, warn: boolean, elevated: boolean): Seg {
  const clamped = Math.max(0, Math.min(100, pct));
  const units = Math.round((clamped / 100) * cells * 2);
  const full = Math.floor(units / 2);
  const half = units % 2;
  const empty = Math.max(0, cells - full - half);
  const filled = '━'.repeat(full) + (half ? '╸' : '');
  const rest = '─'.repeat(empty);
  const role = warn ? 'brass' : elevated ? 'ink' : 'muted';
  return {
    plain: filled + rest,
    painted: (filled ? paint(role, filled) : '') + (rest ? paint('faint', rest) : ''),
  };
}

function makeContextSeg(
  pct: number,
  ctxTokens: number | undefined,
  ctxWindow: number | undefined,
  warn: boolean,
  elevated: boolean,
  tier: 'full' | 'bar8' | 'bar6' | 'text',
): Seg {
  const pctStr = `${pct}%`;
  const pctRole = warn ? 'brass' : elevated ? 'muted' : 'faint';
  if (tier === 'text') {
    const plain = `ctx ${pctStr}`;
    return { plain, painted: paint(pctRole, plain) };
  }
  const gauge = formatContextGauge(pct, tier === 'bar6' ? 6 : 8, warn, elevated);
  if (tier === 'full' && ctxWindow && ctxWindow > 0) {
    const frac = `${fmtTokens(ctxTokens ?? 0)}/${fmtTokens(ctxWindow)}`;
    return {
      plain: `${gauge.plain} ${pctStr} ${frac}`,
      painted: `${gauge.painted} ${paint(pctRole, pctStr)} ${paint('faint', frac)}`,
    };
  }
  return {
    plain: `${gauge.plain} ${pctStr}`,
    painted: `${gauge.painted} ${paint(pctRole, pctStr)}`,
  };
}

function makeTokensSeg(
  totalInput: number,
  totalOutput: number,
  cacheRead: number,
  tier: 'full' | 'io' | 'sum' | 'none',
): Seg | null {
  if (tier === 'none' || totalInput + totalOutput <= 0) return null;
  if (tier === 'sum') {
    const plain = `${fmtTokens(totalInput + totalOutput)} tok`;
    return { plain, painted: paint('faint', plain) };
  }
  const hit = tier === 'full' && totalInput > 0 && cacheRead > 0 ? Math.min(100, Math.round((cacheRead / totalInput) * 100)) : 0;
  const plain = hit > 0 ? `↑${fmtTokens(totalInput)}(${hit}%) ↓${fmtTokens(totalOutput)}` : `↑${fmtTokens(totalInput)} ↓${fmtTokens(totalOutput)}`;
  return { plain, painted: paint('faint', plain) };
}

function joinSegs(segs: Seg[], sep: string): Seg {
  return {
    plain: segs.map((x) => x.plain).join(' · '),
    painted: segs.map((x) => x.painted).join(sep),
  };
}

/**
 * Two-zone priority-trimmed status bar for 60, 80, 100 and 120+ columns:
 * left holds session identity, active mode and folder path; right holds a quiet, right-aligned live telemetry rail
 * (hairline context gauge, token spend with cache ratio, live/settled TPS, and cost or quota windows).
 * Urgent key hints (`ctrl+c`, `esc`) immediately yield telemetry so nothing competes for attention.
 */
export function formatStatusBar(s: StatusBarInput): string {
  const sep = paint('faint', ' · ');
  const sepCols = 3;
  const modeLabel = s.mode === 'plan' ? t('plan mode') : '';

  // Armed key hints take immediate single-line focus with zero competing telemetry.
  if (s.hint) {
    const modelMax = Math.max(12, s.width - (modeLabel ? cols(modeLabel) + sepCols : 0) - 16);
    const modelText = clip(s.model, modelMax);
    const parts: string[] = [paint('muted', modelText)];
    let used = 1 + cols(modelText);
    const pushIf = (plain: string, painted: string) => {
      if (used + sepCols + cols(plain) <= s.width) {
        parts.push(painted);
        used += sepCols + cols(plain);
      }
    };
    if (modeLabel) pushIf(modeLabel, paint('brass', modeLabel));
    if (s.width >= 76 && s.effort) pushIf(s.effort, paint('faint', s.effort));
    const room = Math.max(8, s.width - used - sepCols);
    parts.push(paint('brass', clip(s.hint, room)));
    return `${paint('faint', ' ')}${parts.join(sep)}`;
  }

  // Left core: model and active plan mode never disappear.
  const modelMax = Math.max(12, Math.min(34, s.width - (modeLabel ? cols(modeLabel) + sepCols : 0) - 10));
  const modelText = clip(s.model, modelMax);
  const leftSegs: Seg[] = [{ plain: modelText, painted: paint('muted', modelText) }];
  let leftCols = 1 + cols(modelText);

  const pushLeft = (plain: string, painted: string, maxCols: number): boolean => {
    const need = sepCols + cols(plain);
    if (leftCols + need <= maxCols) {
      leftSegs.push({ plain, painted });
      leftCols += need;
      return true;
    }
    return false;
  };
  if (modeLabel) pushLeft(modeLabel, paint('brass', modeLabel), s.width);

  // Build candidate left extras in priority order (we add as many as fit once the right rail claims its clean width).
  const leftExtras: Seg[] = [];
  if (s.effort) leftExtras.push({ plain: s.effort, painted: paint('faint', s.effort) });
  if (s.activeChildren > 0) {
    const childText = `⎇ ${s.activeChildren}`;
    leftExtras.push({ plain: childText, painted: paint('violet', childText) });
  }
  if (s.activeJobs && s.activeJobs > 0) {
    const bg = `⚙ ${s.activeJobs} bg`;
    leftExtras.push({ plain: bg, painted: paint('faint', bg) });
  }
  if (s.goal && s.goal.total > 0) {
    const goalText = `☑ ${s.goal.done}/${s.goal.total}`;
    leftExtras.push({ plain: goalText, painted: paint('blue', goalText) });
  }
  if (s.branch) {
    const branchText = `⎇ ${t('branch')}`;
    leftExtras.push({ plain: branchText, painted: paint('violet', branchText) });
  }

  const pct =
    s.ctxWindow && s.ctxWindow > 0 && s.ctxTokens !== undefined
      ? Math.max(0, Math.round((s.ctxTokens / s.ctxWindow) * 100))
      : Math.max(0, Math.round(s.ctxPct));
  const warn = pct >= 85 || (!!s.compactAt && !!s.ctxTokens && s.ctxTokens >= s.compactAt);
  const elevated = !warn && pct >= 70;
  const totalIn = s.totalInput ?? 0;
  const totalOut = s.totalOutput ?? 0;
  const cacheRead = s.cacheRead ?? 0;
  const costSeg: Seg | null = s.cost && s.cost > 0 ? { plain: formatCost(s.cost), painted: paint('faint', formatCost(s.cost)) } : null;
  const tpsSeg: Seg | null =
    s.tps && s.tps > 0
      ? { plain: formatTps(s.tps, s.tpsLive), painted: paint(s.tpsLive ? 'muted' : 'faint', formatTps(s.tps, s.tpsLive)) }
      : null;
  const planSegs: Seg[] = s.planWindows.map((w) => ({ plain: w, painted: paint('faint', w) }));

  // Progressive right-rail presets from richest (120+ cols) down to ultra-narrow (60 cols).
  type Preset = { ctx: 'full' | 'bar8' | 'bar6' | 'text'; tok: 'full' | 'io' | 'sum' | 'none'; tps: boolean; cost: boolean; plans: boolean };
  const presets: Preset[] = [
    { ctx: 'full', tok: 'full', tps: true, cost: true, plans: true },
    { ctx: 'bar8', tok: 'full', tps: true, cost: true, plans: true },
    { ctx: 'bar8', tok: 'io', tps: true, cost: true, plans: true },
    { ctx: 'bar6', tok: 'io', tps: true, cost: true, plans: false },
    { ctx: 'bar6', tok: 'sum', tps: true, cost: true, plans: false },
    { ctx: 'bar6', tok: 'none', tps: true, cost: true, plans: false },
    { ctx: 'text', tok: 'none', tps: true, cost: true, plans: false },
    { ctx: 'text', tok: 'none', tps: false, cost: true, plans: false },
    { ctx: 'text', tok: 'none', tps: true, cost: false, plans: false },
    { ctx: 'text', tok: 'none', tps: false, cost: false, plans: false },
  ];

  // Symmetric 1-column inset on both left and right edges so the rail sits calmly inside the composer rule.
  const rightEdge = s.width >= 20 ? s.width - 1 : s.width;
  const wantEffort = s.effort && s.width >= 76 ? sepCols + cols(s.effort) : 0;
  const wantCwd = s.width >= 104 ? sepCols + 14 : 0;
  const minGap = 2;

  let chosenRight: Seg | null = null;
  const pickPreset = (budget: number): Seg | null => {
    for (const p of presets) {
      const segs: Seg[] = [makeContextSeg(pct, s.ctxTokens, s.ctxWindow, warn, elevated, p.ctx)];
      const tok = makeTokensSeg(totalIn, totalOut, cacheRead, p.tok);
      if (tok) segs.push(tok);
      if (p.tps && tpsSeg) segs.push(tpsSeg);
      if (p.cost && costSeg) segs.push(costSeg);
      if (p.plans) segs.push(...planSegs);
      const joined = joinSegs(segs, sep);
      if (cols(joined.plain) <= budget) return joined;
    }
    return null;
  };

  // First try while preserving room for effort + short folder path on wide screens; fall back to full remaining width.
  const comfortableBudget = rightEdge - leftCols - wantEffort - wantCwd - minGap;
  if (comfortableBudget >= 24) chosenRight = pickPreset(comfortableBudget);
  if (!chosenRight) {
    const tightBudget = rightEdge - leftCols - minGap;
    if (tightBudget >= 4) chosenRight = pickPreset(tightBudget);
  }

  const rightCols = chosenRight ? cols(chosenRight.plain) : 0;
  const leftCap = chosenRight ? rightEdge - rightCols - minGap : rightEdge;
  for (const ex of leftExtras) pushLeft(ex.plain, ex.painted, leftCap);

  // Append folder path to left side if comfortable room remains.
  const folder = homePath(s.cwd);
  const remForFolder = leftCap - leftCols - sepCols;
  if (remForFolder >= 10) {
    const clipped = clipStart(folder, Math.min(36, remForFolder));
    pushLeft(clipped, paint('faint', clipped), leftCap);
  }

  const leftStr = `${paint('faint', ' ')}${leftSegs.map((x) => x.painted).join(sep)}`;
  if (!chosenRight) return leftStr;
  const gap = Math.max(minGap, rightEdge - leftCols - rightCols);
  return `${leftStr}${' '.repeat(gap)}${chosenRight.painted}`;
}

/** Quiet, aligned monochrome ledger printed by `/cost`. */
export function formatUsageBlock(u: SessionUsage, opts: { hasPricing: boolean; width: number }): string {
  const sep = paint('faint', ' · ');
  const pct = u.contextWindow > 0 ? Math.max(0, Math.round((u.contextTokens / u.contextWindow) * 100)) : 0;
  const warn = pct >= 85 || (u.compactAt > 0 && u.contextTokens >= u.compactAt);
  const elevated = !warn && pct >= 70;
  const gauge = formatContextGauge(pct, 10, warn, elevated);
  const pctRole = warn ? 'brass' : elevated ? 'muted' : 'faint';

  const ctxParts = [
    `${gauge.painted} ${paint(pctRole, `${pct}%`)}`,
    u.contextWindow > 0 ? paint('muted', `${fmtTokens(u.contextTokens)} / ${fmtTokens(u.contextWindow)}`) : '',
    u.compactAt > 0 ? paint('faint', t('compacts at {n}', { n: fmtTokens(u.compactAt) })) : '',
  ].filter(Boolean);

  const hit = u.totalInput > 0 ? Math.min(100, Math.round((u.cacheRead / u.totalInput) * 100)) : 0;
  const tokParts = [
    paint('muted', t('in {n}', { n: fmtTokens(u.totalInput) })),
    u.cacheRead > 0 ? paint('faint', `${hit}% ${t('cached')}`) : '',
    paint('muted', t('out {n}', { n: fmtTokens(u.totalOutput) })),
    paint('faint', t('{n} requests', { n: u.requests })),
  ].filter(Boolean);

  const avgSpeed = u.streamTokens && u.streamMs && u.streamMs > 0 ? (u.streamTokens / u.streamMs) * 1000 : undefined;
  const speedParts: string[] = [];
  if (u.lastSpeed && u.lastSpeed > 0) speedParts.push(paint('muted', t('{n} last', { n: `${u.lastSpeed < 10 ? u.lastSpeed.toFixed(1) : Math.round(u.lastSpeed)} tok/s` })));
  if (avgSpeed && avgSpeed > 0) speedParts.push(paint('faint', t('{n} avg', { n: `${avgSpeed < 10 ? avgSpeed.toFixed(1) : Math.round(avgSpeed)} tok/s` })));

  const costVal =
    u.cost > 0
      ? paint('muted', `$${u.cost.toFixed(4)}`)
      : paint('faint', opts.hasPricing ? '$0.0000' : t('no price configured'));

  const labels = [t('Context'), t('Tokens'), ...(speedParts.length ? [t('Speed')] : []), t('Cost')];
  const labelW = Math.max(...labels.map((l) => cols(l))) + 2;
  const row = (label: string, body: string) => `  ${paint('faint', padEnd(label, labelW))}${body}`;

  const lines = [
    bold(t('Usage')),
    row(t('Context'), ctxParts.join(sep)),
    row(t('Tokens'), tokParts.join(sep)),
    ...(speedParts.length ? [row(t('Speed'), speedParts.join(sep))] : []),
    row(t('Cost'), costVal),
  ];
  return lines.map((l) => (cols(l) > opts.width ? clip(l, opts.width) : l)).join('\n');
}
