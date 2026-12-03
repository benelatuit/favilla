import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { translate } from '../src/lib/i18n';

// There was nowhere to put an Exa or Tavily key: Settings > Tools > Web search now has a row for
// each keyed service, SearXNG's address and the order, over GET, PUT and POST /api/search (core 6bffb5d).
vi.mock('../src/lib/i18n', async (original) => {
  const i18n = await original<typeof import('../src/lib/i18n')>();
  return { ...i18n, useT: () => (key: string) => i18n.translate('zh-CN', key) };
});
const flags = { remote: false };
vi.mock('../src/lib/remote', () => ({
  get remoteMode() {
    return flags.remote;
  },
}));

const { SearchRows, SearchSettings, engineOrder, moved, testLine, canRun } = await import('../src/components/settings/SearchSettings');
type View = import('../src/components/settings/SearchSettings').SearchView;

const zh = (key: string) => translate('zh-CN', key);
const none = { configured: false, source: null, env: '' } as const;
const view = (over: Partial<View> = {}): View => ({
  keys: {
    brave: { ...none, env: 'BRAVE_API_KEY' },
    tavily: { configured: true, source: 'env', env: 'TAVILY_API_KEY' },
    exa: { configured: true, source: 'settings', env: 'EXA_API_KEY' },
    serper: { ...none, env: 'SERPER_API_KEY' },
  },
  searxng: '',
  engines: [],
  basis: {},
  ...over,
});
const draw = (v: View, tests?: Parameters<typeof SearchRows>[0]['tests']) =>
  renderToStaticMarkup(createElement(SearchRows, { view: v, onView: () => {}, reload: () => {}, tests }));
/** A row's markup, from its own start to the next row. */
const row = (html: string, id: string) => {
  const from = html.indexOf(`data-setting="${id}"`);
  expect(from, id).toBeGreaterThan(-1);
  const to = html.slice(from + 1).search(/data-setting=/);
  return to < 0 ? html.slice(from) : html.slice(from, from + 1 + to);
};
const buttons = (html: string) => [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((m) => ({ text: m[1], disabled: /disabled=""/.test(m[0]) }));

describe('the search keys under Web search', () => {
  it('says where each key comes from and never shows one', () => {
    const html = draw(view());
    expect(row(html, 'search-exa')).toContain(zh('Set'));
    expect(row(html, 'search-tavily')).toContain('来自环境变量 TAVILY_API_KEY');
    expect(row(html, 'search-brave')).toContain(zh('Not set'));
    expect(row(html, 'search-serper')).toContain(zh('Not set'));
    for (const id of ['search-brave', 'search-tavily', 'search-exa', 'search-serper']) {
      expect(row(html, id)).toMatch(/<input type="password"[^>]*value=""/);
      expect(row(html, id)).toContain(`placeholder="${zh('Paste the API key')}"`);
    }
  });

  it('tests a key in use, clears only a saved one, and has nothing to test without a key', () => {
    const html = draw(view());
    // A saved key is cleared from its line, so the fields stay in one column.
    expect(buttons(row(html, 'search-exa'))).toEqual([{ text: zh('Clear key'), disabled: false }, { text: zh('Test'), disabled: false }]);
    expect(row(html, 'search-exa')).toContain(`">${zh('Set')} <button type="button" class="link">${zh('Clear key')}</button></span>`);
    // From the environment: it can be tested, and cleared only where it is set.
    expect(buttons(row(html, 'search-tavily'))).toEqual([{ text: zh('Test'), disabled: false }]);
    expect(buttons(row(html, 'search-brave'))).toEqual([{ text: zh('Test'), disabled: true }]);
  });

  it('says a test that worked with its time, and one that failed with its status and why', () => {
    const html = draw(view(), {
      exa: { ok: true, elapsedMs: 412, status: null, reason: null },
      tavily: { ok: false, elapsedMs: 230, status: 401, reason: 'The provider refused this key.' },
    });
    expect(row(html, 'search-exa')).toContain('能用，用时 412 ms');
    expect(row(html, 'search-exa')).toContain('search-test is-ok');
    expect(row(html, 'search-tavily')).toContain('HTTP 401 · 搜索服务拒绝了这个密钥。');
    expect(row(html, 'search-tavily')).toContain('search-test is-bad');
    expect(row(html, 'search-brave')).not.toContain('search-test');
  });

  it('puts every reason the server gives in the page’s words', () => {
    const t = zh;
    expect(testLine({ ok: false, elapsedMs: 0, status: null, reason: 'No key configured.' }, t)).toBe('还没有设置密钥。');
    expect(testLine({ ok: false, elapsedMs: 12000, status: null, reason: 'The provider could not be reached.' }, t)).toBe('连不上搜索服务。');
    expect(testLine({ ok: false, elapsedMs: 300, status: 429, reason: 'Rate limit or quota reached.' }, t)).toBe('HTTP 429 · 已达到频率或额度上限。');
    expect(testLine({ ok: false, elapsedMs: 300, status: 200, reason: 'Invalid search response.' }, t)).toBe('HTTP 200 · 搜索服务的回应无法识别。');
    expect(testLine({ ok: false, elapsedMs: 300, status: 502, reason: 'The provider returned HTTP 502.' }, t)).toBe('HTTP 502 · 搜索服务返回了错误。');
  });

  it('shows the SearXNG address in use, saved or from SEARXNG_URL', () => {
    expect(row(draw(view()), 'search-searxng')).toContain(zh('Not set'));
    const env = row(draw(view({ searxng: 'http://127.0.0.1:8888' })), 'search-searxng');
    expect(env).toContain('来自环境变量 SEARXNG_URL');
    expect(env).toContain('value="http://127.0.0.1:8888"');
    const saved = row(draw(view({ searxng: 'http://127.0.0.1:8888', basis: { '["search","searxng"]': 'x' } })), 'search-searxng');
    expect(saved).toContain(zh('Set'));
    // Nothing to save until the address is changed.
    expect(buttons(saved)).toEqual([{ text: zh('Save'), disabled: true }]);
  });

  it('lists the engines in the order they are asked, automatic until one is moved', () => {
    expect(engineOrder(view())).toEqual(['exa', 'tavily']);
    expect(engineOrder(view({ keys: { ...view().keys, exa: { ...none, env: 'EXA_API_KEY' }, tavily: { ...none, env: 'TAVILY_API_KEY' } } }))).toEqual(['duckduckgo', 'bing']);
    expect(engineOrder(view({ searxng: 'http://127.0.0.1:8888' }))).toEqual(['exa', 'tavily', 'searxng']);
    expect(engineOrder(view({ engines: ['tavily', 'brave', 'exa'] }))).toEqual(['tavily', 'brave', 'exa']);
    expect(moved(['exa', 'tavily', 'searxng'], 1, -1)).toEqual(['tavily', 'exa', 'searxng']);
    expect(moved(['exa', 'tavily', 'searxng'], 1, 1)).toEqual(['exa', 'searxng', 'tavily']);
    expect(moved(['exa', 'tavily'], 0, -1)).toEqual(['exa', 'tavily']);
    expect(canRun(view(), 'brave')).toBe(false);
    expect(canRun(view(), 'bing')).toBe(true);

    const auto = row(draw(view()), 'search-order');
    expect(auto).toContain(zh('Automatic: the first that can run, the next only when it fails.'));
    expect(auto).not.toContain(zh('Restore automatic'));
    expect([...auto.matchAll(/search-order-name">([^<]+)</g)].map((m) => m[1])).toEqual(['Exa', 'Tavily']);
    expect(auto).toContain('aria-label="上移 Exa" data-tip="上移 Exa"');
    // The first cannot go up, the last cannot go down.
    expect(auto).toMatch(/disabled="" aria-label="上移 Exa"/);
    expect(auto).toMatch(/disabled="" aria-label="下移 Tavily"/);

    // With no key and no address the server asks DuckDuckGo and Bing together, and the row says so.
    const keyless = row(draw(view({ keys: { ...view().keys, exa: { ...none, env: 'EXA_API_KEY' }, tavily: { ...none, env: 'TAVILY_API_KEY' } } })), 'search-order');
    expect([...keyless.matchAll(/search-order-name">([^<]+)</g)].map((m) => m[1])).toEqual(['DuckDuckGo', 'Bing']);
    expect(keyless).toContain(zh('Each search asks every service in the list.'));
    expect(keyless).not.toContain(zh('Restore automatic'));

    const custom = row(draw(view({ engines: ['tavily', 'brave', 'exa'] })), 'search-order');
    expect(custom).toContain(zh('Each search asks every service in the list.'));
    expect(custom).toContain(`<button type="button" class="link">${zh('Restore automatic')}</button>`);
    // A service in the list with no key is said to have none.
    expect(custom).toMatch(/<li class="is-off"><span class="search-order-at">2<\/span><span class="search-order-name">Brave<\/span><span class="search-order-off">未设置<\/span>/);
  });

  it('on the phone says the keys are set on the computer and asks nothing', () => {
    flags.remote = true;
    try {
      const html = renderToStaticMarkup(createElement(SearchSettings));
      expect(html).toContain(zh('Search keys are set and tested on the computer.'));
      expect(html).not.toContain('<input');
      expect(html).not.toContain('<button');
    } finally {
      flags.remote = false;
    }
    // On the computer the rows wait for the view.
    expect(renderToStaticMarkup(createElement(SearchSettings))).toBe('');
  });
});
