import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { hasVividGround, inferDomainWorld } from '../src/prompt/domain-taste';
import { dealAppStyles, dealDirections, designGuide, promptAsset } from '../src/prompt/system';
import { BrowserSession, findBrowser } from '../src/tools/browser';
import { designReport, MEASURE_SCRIPT, type DesignMeasure } from '../src/tools/design-measure';

const headingNames = (note: string) => [...note.matchAll(/^## (.+)$/gm)].map((m) => m[1]);

describe('v23 cross-domain taste, divergence & measure accuracy', () => {
  it('keeps synthetic seeds neutral while classifying real requests into domain worlds', () => {
    for (const seed of ['session-a', 'seed-0', 'hue-14', 'fit-99', 'short']) {
      expect(inferDomainWorld(seed), seed).toBeNull();
    }
    expect(inferDomainWorld('s1:做一款比 Clash Party 体验更好的代理客户端，带节点延迟监控')).toBe('instrument-tech');
    expect(inferDomainWorld('s2:做一个老街炭火烘焙与手作茶室的官网')).toBe('craft-atelier');
    expect(inferDomainWorld('s3:Design an online monograph & archive for a typography museum')).toBe('editorial-press');
    expect(inferDomainWorld('s4:Build a tour & vinyl release site for an indie synth band')).toBe('stage-culture');
    expect(inferDomainWorld('s5:写一个家庭买菜食谱与每日习惯打卡小程序')).toBe('consumer-warm');
  });

  it('aligns app styles and page directions to domain lineage without collapsing multi-session divergence', () => {
    for (let i = 0; i < 25; i++) {
      const techApp = dealAppStyles(`sess-${i}:做一款专业网络代理与抓包延迟监控终端客户端`);
      expect(techApp).not.toContain('Pastel consumer');
      expect(techApp).toContain('Signature:');
      expect(techApp).toContain('Insider craft cue: treat chrome like a calibrated instrument');
    }

    const dirSeen = new Set<string>();
    const palSeen = new Set<string>();
    for (let i = 0; i < 36; i++) {
      const note = dealDirections(`atelier-${i}:做一个老街炭火烘焙、手冲咖啡与陶器工坊的官网`);
      dirSeen.add(headingNames(note)[0]);
      palSeen.add(/^Palette "([^"]+)"/m.exec(note)![1]);
      const ground = /ground (#[0-9a-f]{6})/i.exec(note)![1];
      expect(hasVividGround(ground), ground).toBe(false);
      expect(note).toContain('Insider craft cue: let material warmth lead');
    }
    expect(dirSeen.size).toBeGreaterThanOrEqual(4);
    expect(palSeen.size).toBeGreaterThanOrEqual(5);

    const stage = dealDirections('stage-1:Design an indie vinyl album & live synth festival landing page');
    expect(stage).toContain('Insider craft cue: commit to poster/stage tension');
  });

  it('keeps universal craft floor decoupled from single-style aesthetic lock-in across prompt assets', () => {
    const ui = designGuide('browser', true);
    expect(ui).toContain('Domain lineage & point of view');
    expect(ui).toContain('{measure: true}');
    expect(ui).not.toMatch(/\{\{\w+\}\}/);

    const art = promptAsset('visual-art');
    expect(art).toContain('Reject the stock composition & match medium to form');
    expect(art).toContain('plein-air');
    expect(art).not.toMatch(/\{\{\w+\}\}/);

    const craft = promptAsset('style-craft');
    expect(craft).toContain('# Judgment & Clarity');
    expect(craft).toContain('domain craft');
    expect(craft).not.toMatch(/\{\{\w+\}\}/);
  });

  it('allows 13px compact workbench density while keeping 14px minimum on long editorial pages', () => {
    const base: DesignMeasure = {
      sizes: 4,
      body: 13,
      scale: 2.2,
      lineHeight: 1.5,
      cjk: false,
      saturated: 1,
      labels: 0,
      pillShare: 0,
      gradients: 0,
      blurs: 0,
      emoji: 0,
      foldWords: 90,
      pictureShare: 20,
      families: ['Geist'],
      height: 820,
      groundChanges: 0,
      groundColours: 1,
      boxedText: 65,
      tiltedText: 0,
      vividGround: 0,
    };
    expect(designReport(base)).toContain('All design bars met');
    expect(designReport({ ...base, height: 3200 })).toContain('OUTSIDE THE BAR: body 13px (bar: 14 to 20)');
  });

  const exe = findBrowser();
  const browserIt = exe ? it : it.skip;
  let browser: BrowserSession | null = null;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-v23-measure-'));

  afterAll(async () => {
    await browser?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  browserIt('does not let 12px code blocks hijack prose body size or fail pure canvas screens', async () => {
    browser = new BrowserSession(exe!, false);
    await browser.start();
    await browser.viewport(1280, 800);

    const codeHeavyHtml = path.join(tmpDir, 'code-heavy.html');
    const longCode = Array.from({ length: 40 }, (_, i) => `const packetLatency_${i} = measureHop(${i}, 'hk-edge-01', 14.2);`).join('\n');
    fs.writeFileSync(
      codeHeavyHtml,
      `<!doctype html><html><head><meta charset="utf-8"><style>
        body { margin: 0; padding: 48px; background: #f7f7f5; color: #161616; font-family: system-ui, sans-serif; }
        main { max-width: 68ch; }
        h1 { font-size: 32px; line-height: 1.15; margin: 0 0 16px; }
        p { font-size: 16px; line-height: 1.6; margin: 0 0 20px; }
        pre { font-family: Consolas, monospace; font-size: 12px; line-height: 1.45; background: #ededeb; padding: 16px; border-radius: 6px; overflow-x: auto; }
      </style></head><body><main>
        <h1> Edge routing diagnostics </h1>
        <p> Live round-trip telemetry sampled every five seconds across active WireGuard tunnels with zero synthetic smoothing. </p>
        <pre><code>${longCode}</code></pre>
      </main></body></html>`,
    );
    await browser.open(pathToFileURL(codeHeavyHtml).href);
    const mCode = await browser.evaluate<DesignMeasure>(MEASURE_SCRIPT);
    expect(mCode.body).toBe(16);
    expect(designReport(mCode)).toContain('All design bars met');

    const canvasHtml = path.join(tmpDir, 'canvas-game.html');
    fs.writeFileSync(
      canvasHtml,
      `<!doctype html><html><head><meta charset="utf-8"><style>
        body { margin: 0; background: #141517; display: grid; place-items: center; height: 100vh; font-family: system-ui, sans-serif; }
        canvas { width: 960px; height: 640px; background: #1c1e22; display: block; }
      </style></head><body><canvas width="960" height="640"></canvas></body></html>`,
    );
    await browser.open(pathToFileURL(canvasHtml).href);
    const mCanvas = await browser.evaluate<DesignMeasure>(MEASURE_SCRIPT);
    expect(mCanvas.lineHeight).toBe(1.5);
    expect(designReport(mCanvas)).toContain('All design bars met');

    const defectHtml = path.join(tmpDir, 'blind-defects.html');
    fs.writeFileSync(
      defectHtml,
      `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
        body { margin: 0; padding: 48px; background: #e8e8e3; color: #181715; font-family: "PingFang SC", "Microsoft YaHei", sans-serif; font-size: 16px; line-height: 1.7; }
        h2 { font-size: 64px; line-height: 0.95; max-width: 6ch; margin: 0 0 24px; }
        table { width: 100%; border-collapse: collapse; }
        th, td { padding: 8px; text-align: left; }
      </style></head><body>
        <h2>以炭火为炉 以麦香为法</h2>
        <table>
          <thead><tr><th>规则</th><th>目的地</th><th>命中</th><th>动作</th></tr></thead>
          <tbody><tr><td>国内 geoip:private</td><td>128,432</td><td>直连</td></tr></tbody>
        </table>
      </body></html>`,
    );
    await browser.open(pathToFileURL(defectHtml).href);
    const mDefects = await browser.evaluate<DesignMeasure>(MEASURE_SCRIPT);
    expect(mDefects.tableColMismatches).toBe(1);
    expect(mDefects.tightCjkHeadings).toBe(1);
    const rep = designReport(mDefects);
    expect(rep).toContain('OUTSIDE THE BAR: 1 table(s) have mismatched header vs body column counts');
    expect(rep).toContain('OUTSIDE THE BAR: 1 multi-line Chinese heading(s) have tight line-height (< 1.12)');
  }, 60_000);
});
