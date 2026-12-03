import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { answerRules, designGuide, promptAsset } from '../src/prompt/system';
import {
  composeAnswerStyle,
  deleteCustomVoice,
  duplicateVoice,
  voicesView,
  writeCustomVoice,
} from '../src/prompt/style';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-style-'));
process.env.FAVILLA_HOME = path.join(home, 'favilla');
const project = path.join(home, 'project');
fs.mkdirSync(project, { recursive: true });
fs.writeFileSync(path.join(project, 'AGENTS.md'), '# House rules\nKeep it short.\n');

const fake = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ data: [{ id: 'ds' }, { id: 'g' }, { id: 'z' }] }));
});

const { createRuntime } = await import('../src/runtime');
const { startServer } = await import('../src/server/server');
let rt: ReturnType<typeof createRuntime>;

beforeAll(async () => {
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
  const port = (fake.address() as AddressInfo).port;
  fs.mkdirSync(process.env.FAVILLA_HOME!, { recursive: true });
  const models = {
    ds: { contextWindow: 128000, family: 'deepseek' },
    g: { contextWindow: 128000, family: 'gpt' },
    z: { contextWindow: 128000, family: 'minimax' },
  };
  fs.writeFileSync(
    path.join(process.env.FAVILLA_HOME!, 'config.json'),
    JSON.stringify({
      model: 'fake/g',
      tools: 'favilla',
      providers: {
        fake: {
          name: 'Fake',
          api: 'openai-chat',
          baseUrl: `http://127.0.0.1:${port}/v1`,
          auth: 'none',
          local: true,
          models,
        },
      },
    }),
  );
  rt = createRuntime(project, { interactive: false });
});

afterAll(async () => {
  rt.dispose();
  fake.close();
  await fs.promises.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const HEAD = "# The user's instructions: how to write answers";

describe('decoupled writing style & voice system', () => {
  it('defaults to the airy natural layout + conversational exploratory voice with no formulaic boilerplate', () => {
    const def = answerRules('minimax');
    expect(def).toContain('Speaking Voice (Conversational & Exploratory)');
    expect(def).toContain('Layout (Natural & Exploratory)');
    expect(def).toContain('short paragraphs');
    expect(def).toContain('一逗到底');
    expect(def).toContain('Sample chat rhythm');
    expect(def).not.toContain('Example (multi-part edit)');
    expect(def).not.toContain('No parentheses');
    // Unknown or traversal voice names safely fall back to default.
    expect(answerRules('minimax', 'nope')).toBe(def);
    expect(answerRules('minimax', '../base')).toBe(def);
    expect(answerRules('../base')).toBe(def);
  });

  it('supports favilla crisp voice, structured/plain layouts, and applies deepseek punctuation bans only under strict favilla voice', () => {
    const crisp = answerRules('deepseek', 'favilla', 'structured');
    expect(crisp).toContain('Speaking Voice (Favilla Crisp)');
    expect(crisp).toContain('Layout (Structured)');
    expect(crisp).toContain(promptAsset('style-deepseek'));
    expect(crisp).not.toContain('Example (focused bug question)');

    // Conversational and none voices do NOT pull in deepseek punctuation bans that break kaomoji/expressive flow.
    const dsConv = answerRules('deepseek', 'conversational', 'natural');
    expect(dsConv).not.toContain(promptAsset('style-deepseek'));

    const plain = answerRules('minimax', 'none', 'plain');
    expect(plain).not.toContain('# Speaking Voice');
    expect(plain).toContain('No tables, no `#` headings, no bold section labels.');
    expect(plain).toContain('# Judgment & Clarity');

    // Non-tone family factual guards still apply cleanly.
    expect(answerRules('gpt', 'conversational', 'natural')).toContain(promptAsset('style-gpt'));
    expect(answerRules('glm', 'favilla', 'structured')).toContain(promptAsset('style-glm'));
  });

  it('automatically yields built-in speaking voice when an AI persona is active so character cards never clash', async () => {
    const { buildSystemPrompt } = await import('../src/prompt/system');
    const makePrompt = (voiceWithPersona?: 'yield' | 'blend' | 'off', voice = 'favilla', answerFormat: 'natural' | 'structured' | 'plain' = 'structured') =>
      buildSystemPrompt({
        cwd: project,
        model: {
          id: 'ds',
          ref: 'fake/ds',
          name: 'Fake DS',
          provider: 'fake',
          family: 'deepseek',
          contextWindow: 128000,
          maxOutput: 8192,
          vision: true,
          reasoning: true,
          toolProfile: 'favilla',
        } as never,
        shell: { name: 'pwsh', path: 'pwsh' } as never,
        config: { voice, answerFormat, voiceWithPersona } as never,
        role: 'main',
        autonomous: false,
        persona: { name: '林川', text: 'Name: 林川\n\nTemper and way of talking:\n二十岁出头，说话干脆，带清爽颜文字 (｡･ω･｡)。' },
      });

    // Default yield: built-in Favilla colleague voice and DeepSeek () bans are completely stripped!
    const yielded = await makePrompt('yield');
    const voiceAt = yielded.indexOf(HEAD);
    const whoAt = yielded.indexOf('# Persona: 林川');
    const projAt = yielded.indexOf('# Project instructions');
    expect(voiceAt).toBeGreaterThan(0);
    expect(whoAt).toBeGreaterThan(voiceAt);
    expect(projAt).toBeGreaterThan(whoAt);
    expect(yielded).toContain('# Active Character Voice & Readability');
    expect(yielded).toContain('kaomoji/emoji');
    expect(yielded).not.toContain('Speaking Voice (Favilla Crisp)');
    expect(yielded).not.toContain('No parentheses');
    expect(yielded).not.toContain(promptAsset('style-deepseek'));

    // Off: skips the default answer-style section entirely when a persona is active.
    const off = await makePrompt('off');
    expect(off).not.toContain(HEAD);
    expect(off).toContain('# Persona: 林川');

    // Blend: keeps the chosen voice/layout before Persona.
    const blend = await makePrompt('blend', 'favilla', 'plain');
    expect(blend).toContain('Speaking Voice (Favilla Crisp)');
    expect(blend).toContain('No tables, no `#` headings, no bold section labels.');
    expect(blend.indexOf('# Persona: 林川')).toBeGreaterThan(blend.indexOf(HEAD));
  });

  it('supports custom user voices CRUD and /api/voices endpoints cleanly', async () => {
    const created = writeCustomVoice(null, {
      name: '深夜电台',
      description: '安静温和、多短段、不催促。',
      instructions: '像深夜电台聊天一样轻声自然，多用短句与空行分段。',
    });
    expect(created.name).toBe('深夜电台');

    const composed = composeAnswerStyle({ family: 'deepseek', voice: '深夜电台', answerFormat: 'natural' });
    expect(composed).toContain('# Speaking Voice (深夜电台)');
    expect(composed).toContain('深夜电台聊天');
    expect(composed).not.toContain(promptAsset('style-deepseek'));

    const dup = duplicateVoice('conversational');
    expect(dup.name).toContain('Natural & Exploratory');
    expect(dup.instructions).toContain('Speaking Voice (Conversational & Exploratory)');

    const view = voicesView({ voice: '深夜电台', answerFormat: 'natural', voiceWithPersona: 'yield' });
    expect(view.active).toBe('深夜电台');
    expect(view.custom.map((v) => v.name)).toContain('深夜电台');
    expect(view.previewNormal).toContain('深夜电台聊天');
    expect(view.previewNormal).toContain('`###`');
    expect(view.previewWithPersona).toContain('# Active Character Voice & Readability');
    expect(view.previewWithPersona).toContain('clean, refreshing Markdown');

    const srv = await startServer({ runtime: rt, host: '127.0.0.1', port: 0, token: 'tok' });
    try {
      const base = `http://127.0.0.1:${srv.port}`;
      const res = await fetch(`${base}/api/voices`, { headers: { Authorization: 'Bearer tok' } });
      expect(res.status).toBe(200);
      const data = (await res.json()) as { builtin: { id: string }[]; custom: { name: string }[] };
      expect(data.builtin.map((b) => b.id)).toEqual(['conversational', 'favilla', 'none']);
      expect(data.custom.some((v) => v.name === '深夜电台')).toBe(true);

      const dupRes = await fetch(`${base}/api/voices/duplicate`, {
        method: 'POST',
        headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'favilla' }),
      });
      expect(dupRes.status).toBe(200);
      const dupBody = (await dupRes.json()) as { duplicated: string };
      expect(dupBody.duplicated).toContain('Favilla Crisp');

      // Delete the duplicated custom voice cleanly.
      const delRes = await fetch(`${base}/api/voices/delete`, {
        method: 'POST',
        headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: dupBody.duplicated }),
      });
      expect(delRes.status).toBe(200);
    } finally {
      await srv.close();
      deleteCustomVoice(created.name);
      deleteCustomVoice(dup.name);
    }
  });

  it("puts writing style after the defaults for every model, with project files and environment after it", async () => {
    for (const model of ['fake/ds', 'fake/g', 'fake/z']) {
      const sys = (await rt.start({ cwd: project, model })).systemPrompt;
      const at = sys.indexOf(HEAD);
      expect(at, model).toBeGreaterThan(sys.indexOf('# Standards'));
      expect(sys.indexOf('# Project instructions'), model).toBeGreaterThan(at);
      expect(sys.indexOf('# Environment'), model).toBeGreaterThan(sys.indexOf('# Project instructions'));
      expect(sys.slice(at), model).toContain('Speaking Voice (Conversational & Exploratory)');
      expect(sys.split(HEAD).length - 1, model).toBe(1);
    }
  });

  it("tells a model that cannot see to check pages by the browser's numbers, and one that can to look", () => {
    const blind = designGuide('browser', false);
    expect(blind).toContain('You cannot see images');
    expect(blind).toContain('with browser at 1280×800 and 390×844');
    expect(blind).not.toContain('Judge the pictures');
    const seeing = designGuide('browser', true);
    expect(seeing).toContain('Verify with browser in one dual-width pass (check_widths: true');
    expect(seeing).not.toContain('You cannot see images');
    for (const g of [blind, seeing]) expect(g.match(/\{\{\w+\}\}/g) ?? []).toEqual([]);
  });

  it('leaves no placeholder unfilled, in the tools section either, on every tool surface', async () => {
    const file = path.join(process.env.FAVILLA_HOME!, 'config.json');
    const base = fs.readFileSync(file, 'utf8');
    try {
      for (const tools of ['favilla', 'claude', 'codex'] as const) {
        fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(base), tools }));
        const own = createRuntime(project, { interactive: false });
        try {
          const sys = (await own.start({ cwd: project, model: 'fake/g' })).systemPrompt;
          expect(sys.match(/\{\{\w+\}\}/g) ?? [], tools).toEqual([]);
          expect(sys, tools).toMatch(/Use `paint`|Handle image operations/);
        } finally {
          own.dispose();
        }
      }
    } finally {
      fs.writeFileSync(file, base);
    }
  });
});
