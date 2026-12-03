import { afterEach, describe, expect, it } from 'vitest';
import { StreamMeter, formatContextGauge, formatCost, formatStatusBar, formatTps, formatUsageBlock } from '../src/tui/hud';
import { setLanguage, t } from '../src/tui/i18n';
import { cols, strip } from '../src/tui/text';
import { setTerminalTheme } from '../src/tui/theme';

afterEach(() => {
  setLanguage('en');
  setTerminalTheme('dark');
});

describe('StreamMeter live throughput', () => {
  it('excludes TTFT wait, warms up past 350ms, tracks sliding-window speed, and clears on stall or stop', () => {
    const m = new StreamMeter();
    m.start();
    // Waiting 5s before the first token arrives does not pollute TPS.
    expect(m.liveTps(5_000)).toBeUndefined();

    // Stream ~40 tokens over 1.0s (approx 40 t/s).
    const chunk = 'hello world testing tokens '; // ~7 tokens
    m.push(chunk, 5_000);
    // Too early (< 350ms): no jittery first-chunk spike.
    expect(m.liveTps(5_100)).toBeUndefined();

    for (let i = 1; i <= 5; i++) m.push(chunk, 5_000 + i * 200);
    const rate = m.liveTps(6_000);
    expect(rate).toBeDefined();
    expect(rate!).toBeGreaterThan(20);
    expect(rate!).toBeLessThan(80);

    // Silence past 4.5s hides stale speed instead of freezing an old figure.
    expect(m.liveTps(11_000)).toBeUndefined();

    m.stop();
    expect(m.isStreaming()).toBe(false);
    expect(m.liveTps(6_050)).toBeUndefined();
  });
});

describe('telemetry formatting helpers', () => {
  it('formats cost adaptively without rounding tiny costs to zero', () => {
    expect(formatCost(0.0004)).toBe('$0.0004');
    expect(formatCost(0.0042)).toBe('$0.0042');
    expect(formatCost(0.142)).toBe('$0.142');
    expect(formatCost(2.486)).toBe('$2.49');
  });

  it('formats TPS with subtle tilde while streaming and clean rounding when settled', () => {
    expect(formatTps(6.4, true)).toBe('~6.4 t/s');
    expect(formatTps(58.6, true)).toBe('~59 t/s');
    expect(formatTps(64.2, false)).toBe('64 t/s');
  });

  it('renders hairline context gauge with exact cell count and half-step precision', () => {
    expect(formatContextGauge(0, 8, false, false).plain).toBe('────────');
    expect(formatContextGauge(6, 8, false, false).plain).toBe('╸───────');
    expect(formatContextGauge(50, 8, false, false).plain).toBe('━━━━────');
    expect(formatContextGauge(68, 8, false, false).plain).toBe('━━━━━╸──');
    expect(formatContextGauge(100, 8, true, false).plain).toBe('━━━━━━━━');
    for (const pct of [0, 6, 25, 50, 68, 88, 100]) {
      expect(cols(formatContextGauge(pct, 8, pct >= 85, pct >= 70).plain)).toBe(8);
    }
  });
});

describe('formatStatusBar quiet split rail', () => {
  const rich = {
    model: 'claude-sonnet-4-6',
    effort: 'high',
    mode: 'build' as const,
    branch: false,
    activeChildren: 0,
    ctxPct: 68,
    ctxTokens: 136_000,
    ctxWindow: 200_000,
    compactAt: 160_000,
    totalInput: 142_000,
    totalOutput: 8_400,
    cacheRead: 111_000,
    tps: 64.2,
    tpsLive: false,
    cost: 0.142,
    planWindows: [] as string[],
    cwd: '/Users/demo/Projects/favilla',
  };

  it('shows hairline context gauge, token spend with cache ratio, TPS, cost and cwd flush-right at 120 columns', () => {
    const line = strip(formatStatusBar({ ...rich, width: 120 }));
    expect(cols(line)).toBe(119);
    expect(line).toContain('claude-sonnet-4-6 · high');
    expect(line).toContain('━━━━━╸── 68% 136k/200k');
    expect(line).toContain('↑142k(78%) ↓8.4k');
    expect(line).toContain('64 t/s');
    expect(line).toContain('$0.142');
  });

  it('keeps all four metrics cleanly within 80 columns and degrades gracefully at 60 columns', () => {
    const at80 = strip(formatStatusBar({ ...rich, width: 80 }));
    expect(cols(at80)).toBeLessThanOrEqual(80);
    expect(at80).toContain('68%');
    expect(at80).toContain('64 t/s');
    expect(at80).toContain('$0.142');

    setLanguage('zh-CN');
    const at60 = strip(formatStatusBar({ ...rich, mode: 'plan', width: 60 }));
    expect(cols(at60)).toBeLessThanOrEqual(60);
    expect(at60).toContain('claude-sonnet-4-6');
    expect(at60).toContain('规划模式');
    expect(at60).toContain('68%');
  });

  it('shows no fake speed, cost or token spend on a fresh empty session', () => {
    const line = strip(
      formatStatusBar({
        ...rich,
        ctxPct: 0,
        ctxTokens: 0,
        totalInput: 0,
        totalOutput: 0,
        cacheRead: 0,
        tps: undefined,
        cost: 0,
        width: 120,
      }),
    );
    expect(cols(line)).toBe(119);
    expect(line).toContain('──────── 0% 0/200k');
    expect(line).not.toContain('t/s');
    expect(line).not.toContain('$');
    expect(line).not.toContain('↑');
  });

  it('yields telemetry immediately when an urgent key hint is armed', () => {
    setLanguage('zh-CN');
    const line = strip(formatStatusBar({ ...rich, hint: t('press ctrl+c again to quit'), width: 80 }));
    expect(cols(line)).toBeLessThanOrEqual(80);
    expect(line).toContain(t('press ctrl+c again to quit'));
    expect(line).not.toContain('↑142k');
  });
});

describe('formatUsageBlock (/cost ledger)', () => {
  it('renders aligned monochrome context, tokens, speed and cost rows in zh-CN and en within terminal width', () => {
    const usage = {
      contextTokens: 136_000,
      contextWindow: 200_000,
      compactAt: 160_000,
      totalInput: 142_000,
      totalOutput: 8_400,
      cacheRead: 111_000,
      cacheWrite: 0,
      cost: 0.1423,
      requests: 6,
      lastSpeed: 64.2,
      streamTokens: 5800,
      streamMs: 100_000,
    };
    for (const lang of ['en', 'zh-CN'] as const) {
      setLanguage(lang);
      for (const width of [60, 80, 120]) {
        const block = formatUsageBlock(usage, { hasPricing: true, width });
        const lines = block.split('\n').map(strip);
        expect(lines.length).toBe(5);
        for (const l of lines) expect(cols(l)).toBeLessThanOrEqual(width);
        expect(block).toContain('68%');
        expect(block).toContain('$0.1423');
        expect(block).toContain('64 tok/s');
        expect(block).toContain('58 tok/s');
      }
    }
  });
});
