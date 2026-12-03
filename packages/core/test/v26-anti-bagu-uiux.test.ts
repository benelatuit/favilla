import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { findBrokenHtmlAssets } from '../src/tools/diagnostics';
import { BrowserSession, findBrowser } from '../src/tools/browser';
import { pageFacts } from '../src/tools/pageaudit';
import { designReport, MEASURE_SCRIPT, type DesignMeasure } from '../src/tools/design-measure';
import { designGuide } from '../src/prompt/system';

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const base = process.env.TMP || process.env.TEMP || '/tmp';
  const d = fs.mkdtempSync(path.join(base, `${prefix}-`));
  tmpDirs.push(d);
  return d;
}

const chrome = findBrowser();
const session = chrome ? new BrowserSession(chrome, false, { visible: false }) : null;

afterAll(async () => {
  if (session) await session.close();
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

describe('v26 anti-bagu prompt guardrails, HTML broken-asset guard & UI/UX occlusion radar', () => {
  it('catches missing or empty local CSS/JS/IMG assets in HTML while ignoring comments, inline script strings, and external URLs', async () => {
    const dir = makeTmp('v26-html');
    fs.mkdirSync(path.join(dir, 'styles'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'styles', 'empty.css'), '');
    fs.writeFileSync(
      path.join(dir, 'index.html'),
      `<!doctype html>
<html>
<head>
  <link rel="canonical" href="/tea-house" />
  <link rel="stylesheet" href="https://example.com/cdn.css" />
  <link rel="stylesheet" href="styles/editorial.css?v=1" />
  <link rel="stylesheet" href="styles/empty.css" />
  <!-- <script src="scripts/commented-out.js"></script> -->
</head>
<body>
  <img src="data:image/png;base64,iVBORw0KGgo=" alt="" />
  <script>const tpl = '<script src="fake/inline.js"><\\/script>';</script>
  <script type="module" src="./js/panel.js"></script>
</body>
</html>`,
    );

    const broken1 = await findBrokenHtmlAssets(dir, ['index.html']);
    expect(broken1).toEqual([
      {
        htmlFile: 'index.html',
        missing: ['styles/editorial.css', 'styles/empty.css', './js/panel.js'],
      },
    ]);

    fs.mkdirSync(path.join(dir, 'js'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'styles', 'editorial.css'), 'body { margin: 0; }');
    fs.writeFileSync(path.join(dir, 'styles', 'empty.css'), ':root { --ink: #111; }');
    fs.writeFileSync(path.join(dir, 'js', 'panel.js'), 'console.log(1);');

    const broken2 = await findBrokenHtmlAssets(dir, ['index.html']);
    expect(broken2).toEqual([]);
  });

  it('calibrates designReport for semantic workbench hues and flags compact card-prison pages', () => {
    const wb: DesignMeasure = {
      sizes: 4, body: 12, scale: 2.5, lineHeight: 1.65, cjk: true,
      saturated: 4, labels: 0, pillShare: 0, gradients: 0, blurs: 0, emoji: 0,
      foldWords: 90, pictureShare: 0, families: ['IBM Plex Sans'], height: 920,
      groundChanges: 0, groundColours: 1, boxedText: 28, tiltedText: 0, vividGround: 0,
      workbench: true,
    };
    expect(designReport(wb)).toContain('All design bars met');

    const nestedPrison: DesignMeasure = { ...wb, nestedBoxes: 2 };
    expect(designReport(nestedPrison)).toContain('2 boxes nested three levels deep');

    const guide = designGuide('browser', true);
    expect(guide).toContain('fake SaaS topbar');
    expect(guide).toContain('演示数据');
    expect(guide).toContain('one parallel `write` batch');
  });

  it.skipIf(!session)('detects fixed bottom bar occlusion, colliding sibling buttons, and empty mount containers in Chromium', async () => {
    await session!.start();
    const dir = makeTmp('v26-audit');
    const htmlPath = path.join(dir, 'bad.html');
    fs.writeFileSync(
      htmlPath,
      `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  body { margin: 0; font-family: system-ui, sans-serif; background: #141517; color: #eceae4; }
  .wrap { padding: 24px; }
  .row { position: relative; height: 40px; margin-bottom: 16px; }
  .b1, .b2 { position: absolute; top: 0; height: 36px; padding: 0 14px; background: #262930; color: #eceae4; border: 1px solid #3c4049; }
  .b1 { left: 0; width: 130px; }
  .b2 { left: 108px; width: 120px; }
  #orderbook-rows { width: 320px; height: 220px; border: 1px solid #2e323b; background: #1a1c20; margin-bottom: 620px; }
  .last-item { font-size: 16px; line-height: 1.7; margin: 0; }
  .dock { position: fixed; left: 0; right: 0; bottom: 0; height: 88px; background: #1f2421; display: flex; align-items: center; padding: 0 24px; }
</style>
</head>
<body>
  <div class="wrap">
    <div class="row"><button class="b1">超时配置下调</button><button class="b2">限流触发</button></div>
    <section id="orderbook-rows"></section>
    <p class="last-item">油豆腐 100 g 小火慢煮十分钟</p>
  </div>
  <footer class="dock">炉前计时台 20:00</footer>
</body>
</html>`,
    );

    await session!.viewport(1280, 800, true);
    await session!.open(pathToFileURL(htmlPath).href);
    const facts = await pageFacts(session!, false);
    expect(facts).toContain('bottom content permanently occluded by fixed bar');
    expect(facts).toContain('油豆腐 100 g');
    expect(facts).toContain('interactive controls overlapping each other');
    expect(facts).toContain('超时配置下调');
    expect(facts).toContain('unpopulated empty stage/panel container');
    expect(facts).toContain('#orderbook-rows');

    const m = await session!.evaluate<DesignMeasure>(MEASURE_SCRIPT);
    expect(typeof m.workbench).toBe('boolean');
  });
});
