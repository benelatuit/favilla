import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BrowserSession, findBrowser } from '../src/tools/browser';
import { pageFacts } from '../src/tools/pageaudit';
import { designReport, MEASURE_SCRIPT, type DesignMeasure } from '../src/tools/design-measure';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-v28-'));
process.env.FAVILLA_HOME = home;
const project = path.join(home, 'project');
fs.mkdirSync(project, { recursive: true });

let replies = 0;
let holdSecondTurn: Promise<void> | null = null;
const fake = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', async () => {
    if (req.url?.endsWith('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'm1' }] }));
      return;
    }
    const n = ++replies;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const chunk = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
    chunk({ choices: [{ index: 0, delta: { role: 'assistant', content: `reply ${n}` } }] });
    if (n === 2 && holdSecondTurn) await holdSecondTurn;
    chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
    chunk({ choices: [], usage: { prompt_tokens: 400, completion_tokens: 5 } });
    res.end('data: [DONE]\n\n');
  });
});

const { createRuntime } = await import('../src/runtime');
let rt: ReturnType<typeof createRuntime>;
const chrome = findBrowser();
const browser = chrome ? new BrowserSession(chrome, false, { visible: false }) : null;

beforeAll(async () => {
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(fake.address() as AddressInfo).port}/v1`;
  fs.writeFileSync(
    path.join(home, 'config.json'),
    JSON.stringify({
      model: 'fake/m1',
      providers: { fake: { api: 'openai-chat', baseUrl: base, auth: 'none', local: true, models: { m1: { contextWindow: 32000 } } } },
    }),
  );
  rt = createRuntime(project, { interactive: false });
});

afterAll(async () => {
  if (browser) await browser.close();
  rt.dispose();
  fake.close();
  try { await fs.promises.rm(home, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }); } catch {}
});

describe('v28 non-destructive parallel branching, lineage depth & anti-caption-slop radar', () => {
  it('keeps a streaming parent session running when forking a non-destructive side branch, and tracks multi-gen lineage + divergent title', async () => {
    const root = await rt.start({ cwd: project, deferProjectFacts: true });
    await root.send('设计一套像素风酒馆主界面');
    expect(root.meta.title).toContain('设计一套像素风酒馆主界面');
    const firstReplyId = root.messages[1].id;

    let release!: () => void;
    holdSecondTurn = new Promise<void>((r) => { release = r; });

    const liveTurn = root.send('继续补充吧台灯光细节');
    for (let i = 0; i < 40 && root.status !== 'running'; i++) await new Promise((r) => setTimeout(r, 15));
    expect(root.status).toBe('running');

    // Forking a side branch (`!replace && !undo`) MUST NOT stop the running parent session!
    const { session: b1 } = await rt.branch(root, firstReplyId, 'after');
    expect(root.status).toBe('running');
    expect(b1.meta.branchOf).toEqual({ id: root.id, title: root.meta.title, message: firstReplyId });

    release();
    holdSecondTurn = null;
    await liveTurn;
    expect(root.messages.at(-1)?.parts.some((p) => p.type === 'text' && p.text.includes('reply 2'))).toBe(true);

    // First divergent prompt in `b1` updates `b1.meta.title` while preserving `b1.meta.branchOf.title`.
    await b1.send('改用复古琥珀单色 CRT 方案');
    expect(b1.meta.title).toContain('改用复古琥珀单色');
    expect(b1.meta.branchOf?.title).toContain('设计一套像素风酒馆主界面');

    // Multi-generation forks record `depth` and `rootId`.
    const { session: b2 } = await rt.branch(b1, b1.messages.at(-1)!.id, 'after');
    expect(b2.meta.branchOf).toEqual({
      id: b1.id,
      title: b1.meta.title,
      message: b1.messages.at(-1)!.id,
      depth: 2,
      rootId: root.id,
    });
    const { session: b3 } = await rt.branch(b2, b2.messages.at(-1)!.id, 'after');
    expect(b3.meta.branchOf?.depth).toBe(3);
    expect(b3.meta.branchOf?.rootId).toBe(root.id);
  });

  it.skipIf(!browser)('flags formulaic heading+sub-caption pairs in designReport and README hints / left poster stamps in pageFacts', async () => {
    await browser!.start();
    const htmlPath = path.join(project, 'slop.html');
    fs.writeFileSync(
      htmlPath,
      `<!doctype html><html><body style="margin:0;background:#14161a;color:#e6e8ec;font-family:system-ui">
        <div style="position:relative;width:1100px;height:420px;margin:20px auto">
          <canvas width="1100" height="420" style="width:1100px;height:420px;display:block;background:#1e2430"></canvas>
          <div style="position:absolute;left:48px;top:90px;max-width:420px">
            <h1 style="margin:0;font-size:42px">风雪驿站</h1>
            <p style="margin:8px 0 0;font-size:15px;color:#b8c0cc">风雪把山谷的声音压得很低，只剩一盏残灯。</p>
          </div>
        </div>
        <section style="padding:20px 90px">
          <h2 style="margin:0;font-size:26px">节奏预设</h2><p style="margin:6px 0 20px;font-size:14px;color:#9aa2b0">选择内置节奏快速试听不同律动。</p>
          <h2 style="margin:0;font-size:26px">步进音序</h2><p style="margin:6px 0 20px;font-size:14px;color:#9aa2b0">十六步网格实时编排四个声部。</p>
          <h2 style="margin:0;font-size:26px">滤波调制</h2><p style="margin:6px 0 20px;font-size:14px;color:#9aa2b0">调整截止频率与共振塑造音色边缘。</p>
          <p style="margin:12px 0;font-size:13px;color:#9aa2b0">点击任意事件关联下方日志查看详情</p>
        </section>
      </body></html>`,
    );
    await browser!.viewport(1280, 800, true);
    await browser!.open(pathToFileURL(htmlPath).href);
    const facts = await pageFacts(browser!, false);
    expect(facts).toContain('README-style tutorial/spec copy');
    expect(facts).toContain('cliché left-pinned heading+subtitle block');

    const m = await browser!.evaluate<DesignMeasure>(MEASURE_SCRIPT);
    expect(m.headingCount).toBe(4);
    expect(m.subtitledHeadings).toBe(4);
    expect(designReport(m)).toContain('4 of 4 headings trail a formulaic small sub-caption');
  }, 30000);
});
