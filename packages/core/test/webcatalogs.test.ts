import { deflateSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { catalogsFor } from '../src/tools/webcatalogs';

const load = (s: string) => vi.fn(async () => Buffer.from(s));
const lookup = (q: string) => catalogsFor(q)[0].lookup;

describe('public source catalogs', () => {
  it('limits disclosure to relevant catalogs, with no general music or encyclopedia API', () => {
    for (const q of ['today’s weather', 'find this song 歌名', 'Wikipedia dogs', 'StackOverflow widget', 'site:example.org RFC 1234', 'Python 3.6 pathlib']) expect(catalogsFor(q)).toEqual([]);
    expect(catalogsFor('Python stdlib GitHub issue').map(x => x.label)).toEqual(['Python documentation', 'GitHub']);
  });
  it('resolves only catalog entries, not invented documentation URLs', async () => {
    const bytes = Buffer.concat([Buffer.from('# Sphinx inventory version 2\n# Project: Python\n# Version: 3.test\n# compressed using zlib\n'), deflateSync('pathlib py:module 1 library/pathlib.html#module-$ -\npathlib.Path py:class 1 library/pathlib.html#$ -\npathlib.PurePath py:class 1 library/pathlib.html#$ -\nbad py:module 1 //outside.org/ -\n')]);
    const get = vi.fn(async () => bytes);
    const search = lookup('Python pathlib.Path example');
    expect((await search(get, 'inventory')).map(r => r.url)).toEqual(['https://docs.python.org/3/library/pathlib.html#pathlib.Path']);
    for (const q of ['site:docs.python.org pathlib Path example', 'Python pathlib Path example']) {
      expect((await lookup(q)(get, 'inventory')).map(r => r.url)).toEqual(['https://docs.python.org/3/library/pathlib.html#pathlib.Path']);
    }
    expect(catalogsFor('site:docs.python.org/old pathlib')).toEqual([]);
    expect((await lookup('Python pathlib Path vs PurePath')(get, 'inventory'))[0].url).toMatch(/#module-pathlib$/);
    expect(catalogsFor('-site:docs.python.org pathlib')).toEqual([]);
    expect(await lookup('Python bad')(get, 'inventory')).toEqual([]);
    expect(get).toHaveBeenCalledTimes(1);
    await expect(search(load('<html>Login</html>'), 'different')).rejects.toThrow('inventory');
  });
  it('checks the returned identity for manuals, registry records and standards', async () => {
    const now = vi.spyOn(Date, 'now');
    for (const [i,q] of ['printf(3)', 'man 3 printf'].entries()) {
      now.mockReturnValue(10_000 * (i+1));
      const fetch = load('PRINTF(3) library functions\n');
      expect(await lookup(q)(fetch,false)).toHaveLength(1);
      expect(fetch).toHaveBeenCalledWith('https://man.archlinux.org/man/printf.3.en.txt','text/plain');
      expect(await lookup(q)(fetch,false)).toEqual([]);
      expect(fetch).toHaveBeenCalledTimes(1);
      now.mockReturnValue(10_000 * (i+1) + 2000);
      expect(await lookup(q)(load('PRINTF(1)'),false)).toEqual([]);
    }
    now.mockRestore();
    expect(await lookup('RFC 123')(load('{"doc_id":"RFC456","title":"Other"}'),false)).toEqual([]);
    expect((await lookup('RFC 123')(load('{"doc_id":"RFC123","title":"Example"}'),false))[0].url).toContain('rfc123.txt');
    const get = load('{"name":"@sample/widget","version":"1.0.3"}');
    expect((await lookup('npm view @sample/widget')(get,false))[0].title).toBe('@sample/widget 1.0.3');
    expect(get).toHaveBeenCalledWith('https://registry.npmjs.org/@sample%2fwidget/latest','application/json');
    expect(await lookup('npm view other')(get,false)).toEqual([]);
  });
  it('returns PyPI publisher release links, without accepting links to other packages', async () => {
    const item = (p: string) => `<item><title>1.0rc1</title><link>https://pypi.org/project/${p}/1.0rc1/</link></item>`;
    const get = load(`<rss><channel>${item('sample-pkg')}${item('spam')}</channel></rss>`);
    expect((await lookup('PyPI sample_pkg release history')(get,false)).map(r => r.url)).toEqual(['https://pypi.org/project/sample-pkg/1.0rc1/']);
    expect(get).toHaveBeenCalledWith('https://pypi.org/rss/project/sample-pkg/releases.xml','text/xml');
  });
  it('rejects foreign and malformed GitHub destinations and distinguishes issue threads from release notes', async () => {
    const items = ['https://github.com/test/sample/issues/7','https://github.com.attacker.test/test/sample/issues/7','https://name@github.com/test/sample/issues/7','https://github.com/test/sample/settings'].map(html_url => ({html_url,title:'sample regression'}));
    const get = load(JSON.stringify({items}));
    expect((await lookup('test/sample issue regression')(get,false)).map(r => r.url)).toEqual([items[0].html_url]);
    expect(get.mock.calls[0]).toContain('https://api.github.com/search/issues?q=is%3Aissue%20repo%3Atest%2Fsample%20regression&per_page=5');
  });

  it('resolves Rust error codes, PEPs, MDN static index, crates.io, arXiv /abs and owner/repo without false slash matches', async () => {
    expect(catalogsFor('Rust E0382 borrow of moved value').map(x => x.label)).toEqual(['Rust error index']);
    const rustHit = await lookup('Rust E0382 borrow')(load('<html><title>E0382</title></html>'), false);
    expect(rustHit.map(r => r.url)).toEqual(['https://doc.rust-lang.org/error_codes/E0382.html']);

    expect(catalogsFor('PEP 668 externally managed').map(x => x.label)).toEqual(['PEP index']);
    const pepGet = load(JSON.stringify({ '668': { title: 'Marking Python base environments as externally managed' } }));
    expect((await lookup('PEP 668 externally managed')(pepGet, 'pep-proxy')).map(r => r.url)).toEqual(['https://peps.python.org/pep-0668/']);
    expect(pepGet).toHaveBeenCalledWith('https://peps.python.org/api/peps.json', 'application/json');

    expect(catalogsFor('Object.groupBy return value').map(x => x.label)).toEqual(['MDN Web Docs']);
    const mdnGet = load(JSON.stringify([
      { title: 'Object.groupBy()', url: '/en-US/docs/Web/JavaScript/Reference/Global_Objects/Object/groupBy' },
      { title: 'Object', url: '/en-US/docs/Web/JavaScript/Reference/Global_Objects/Object' },
    ]));
    expect((await lookup('Object.groupBy return value')(mdnGet, 'mdn-proxy')).map(r => r.url)).toEqual([
      'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Object/groupBy',
    ]);
    expect(mdnGet).toHaveBeenCalledWith('https://developer.mozilla.org/en-US/search-index.json', 'application/json');

    const now = vi.spyOn(Date, 'now');
    now.mockReturnValue(50_000);
    const crateGet = load(JSON.stringify({ crates: [{ id: 'serde', name: 'serde', max_stable_version: '1.0.200', description: 'Serialization' }] }));
    expect((await lookup('crates.io serde')(crateGet, false)).map(r => r.url)).toEqual(['https://crates.io/crates/serde']);

    now.mockReturnValue(80_000);
    const arxivGet = load('<html><head><meta name="citation_title" content="Llama 2" /><meta name="citation_abstract" content="Open foundation models." /></head><body>2307.09288</body></html>');
    expect((await lookup('arXiv:2307.09288v2')(arxivGet, false)).map(r => r.url)).toEqual(['https://arxiv.org/abs/2307.09288v2']);
    expect(arxivGet).toHaveBeenCalledWith('https://arxiv.org/abs/2307.09288v2', 'text/html');
    now.mockRestore();

    expect(catalogsFor('BurntSushi/ripgrep --hidden').map(x => x.label)).toEqual(['GitHub']);
    const ghIssueGet = load(JSON.stringify({ html_url: 'https://github.com/microsoft/TypeScript/issues/30581', title: 'Correlated union types' }));
    expect((await lookup('microsoft/TypeScript#30581')(ghIssueGet, false)).map(r => r.url)).toEqual(['https://github.com/microsoft/TypeScript/issues/30581']);

    for (const nonRepo of ['async/await stack trace', 'CI/CD pipeline', 'HTTP/2 multiplexing', 'Go net/http timeout', 'text/html parser', 'score 10/11']) {
      expect(catalogsFor(nonRepo)).toEqual([]);
    }
  });
});
