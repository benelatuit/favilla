import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { translate } from '../src/lib/i18n';

// The shadow tests are kept, in a group of
// their own, and said as they are now. The sub-agent row said it followed the session's model with a model chosen.
vi.mock('../src/lib/i18n', async (original) => {
  const i18n = await original<typeof import('../src/lib/i18n')>();
  return { ...i18n, useT: () => (key: string) => i18n.translate('zh-CN', key) };
});
let state: Record<string, unknown> = {};
vi.mock('../src/lib/store', async (original) => ({ ...(await original<typeof import('../src/lib/store')>()), useStore: (select: (s: unknown) => unknown) => select(state) }));

const { ModelSettings } = await import('../src/components/settings/ModelSettings');

const zh = (key: string) => translate('zh-CN', key);
const SHADOW = 'A model of another family writes tests from the request alone, and a change that fails them is sent back once. Works in Go, node --test, vitest, jest and pytest projects; tested on Go only. While on, each turn takes about twice the requests.';
const models = [
  { ref: 'fixture/fixture-large', name: 'Fixture large', contextWindow: 200_000 },
  { ref: 'fixture/fixture-small', name: 'Fixture small', contextWindow: 64_000 },
];
const draw = (config: Record<string, unknown> = {}) => {
  state = {
    info: { basis: 'b', config: { model: 'fixture/fixture-large', effort: 'high', subagentModel: '', compactAt: 0.82, windows: [], visions: [], ...config } },
    providers: [{ id: 'fixture', name: 'Local fixture', configured: true, state: 'ready', models }],
  };
  return renderToStaticMarkup(createElement(ModelSettings));
};
/** A row's markup, from its own start to the next row or group. */
const row = (html: string, id: string) => {
  const from = html.indexOf(`data-setting="${id}"`);
  expect(from, id).toBeGreaterThan(-1);
  const to = html.slice(from + 1).search(/data-setting=|<section/);
  return to < 0 ? html.slice(from) : html.slice(from, from + 1 + to);
};
/** Each group of the page: its heading and its rows. */
const groups = (html: string) =>
  html.split('<section class="set-group"').slice(1).map((g) => ({ title: /<h3>([^<]*)<\/h3>/.exec(g)?.[1] ?? '', rows: [...g.matchAll(/class="set-row [^"]*" data-setting="([^"]+)"/g)].map((m) => m[1]) }));

describe('the models page', () => {
  it('has the shadow tests alone in the last group, Experimental, said as they are now and off with no model', () => {
    const html = draw();
    const all = groups(html);
    expect(all.at(-1)).toEqual({ title: zh('Experimental'), rows: ['shadow-tests'] });
    expect(all.filter((g) => g.rows.includes('shadow-tests'))).toHaveLength(1);
    const shadow = row(html, 'shadow-tests');
    expect(shadow).toContain(zh(SHADOW));
    expect(zh(SHADOW)).toContain('node --test、vitest、jest 和 pytest');
    expect(shadow).toContain(zh('Off until you pick a model.'));
    expect(shadow).not.toContain(zh('Turn off'));
  });

  it('says the sub-agents follow the session model only while no model is chosen for them', () => {
    const none = row(draw(), 'subagent-model');
    expect(none).toContain(zh("The session's own model, unless you ask for another in a message."));
    expect(none).not.toContain(zh('Reset to default'));
    const chosen = row(draw({ subagentModel: 'fixture/fixture-small', shadowModel: 'fixture/fixture-small' }), 'subagent-model');
    expect(chosen).not.toContain('沿用');
    expect(chosen).toContain(`<button type="button" class="link">${zh('Reset to default')}</button>`);
  });

  it('offers to turn the shadow tests off once a model is chosen for them', () => {
    const shadow = row(draw({ shadowModel: 'fixture/fixture-small' }), 'shadow-tests');
    expect(shadow).toContain(`<button type="button" class="link">${zh('Turn off')}</button>`);
    expect(shadow).not.toContain(zh('Off until you pick a model.'));
  });
});
