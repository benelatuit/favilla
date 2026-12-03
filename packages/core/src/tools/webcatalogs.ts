import { inflateSync } from 'node:zlib';
import { DOMParser } from 'linkedom';
import type { SearchResult } from './websearch';
import { rememberCatalogText } from './webpage';

type Load = (url: string, type: string) => Promise<Buffer>;
interface Catalog {
  label: string;
  host: string;
  api: string;
  lookup: (load: Load, proxy: string | false) => Promise<SearchResult[]>;
}

const docs = 'https://docs.python.org/3/';
const inventories = new Map<string | false, { at: number; names: Map<string, string> }>();
const pepIndexes = new Map<string | false, { at: number; titles: Map<string, string> }>();
const mdnIndexes = new Map<string, { at: number; docs: { title: string; url: string }[] }>();
let nextManual = 0;
let nextCrate = 0;
let nextArxiv = 0;

function inventory(bytes: Buffer) {
  const header = bytes.subarray(0, 350).toString('latin1').match(/^# Sphinx inventory version 2\n# Project: Python\n# Version: [^\n]+\n# [^\n]*zlib[^\n]*\n/);
  if (!header) throw Error('unexpected Python inventory');
  const text = inflateSync(bytes.subarray(header[0].length), { maxOutputLength: 8 << 20 }).toString();
  const names = new Map<string, string>();
  for (const line of text.split('\n')) {
    const m = /^([\w.]+) py:(module|function|class|method|exception|attribute|data) -?\d+ (library\/[\w.-]+\.html(?:#[\w.$-]+)?) /.exec(line);
    if (m && (m[2] === 'module' || m[1].includes('.'))) names.set(m[1], docs + m[3].replace(/\$$/, () => m[1]));
  }
  return names;
}

const NON_REPO_PREFIX = /^(?:https?|tcp|udp|ip|ssl|tls|quic|wss?|ci|cd|io|i|os|net|fmt|sync|crypto|encoding|database|path|filepath|context|runtime|testing|cmd|pkg|internal|src|lib|docs?|api|bin|usr|etc|var|opt|tmp|dev|proc|sys|text|application|image|audio|video|multipart|font|linux|darwin|windows|freebsd|amd64|arm64|x86|utf|iso|ac|dc|async|try|read|write|input|output|client|server|pub|sub|master|slave|main|origin|head|refs|pull|issues?|blob|tree|raw|true|false|yes|no|and|or|on|off|v\d+)$/i;
const NON_REPO_SUFFIX = /^(?:ip|cd|tls|ssl|http\d?|await|catch|write|output|server|sub|slave|false|no|or|off|html?|xml|json|plain|css|javascript|octet-stream|event-stream|form-data|png|jpe?g|webp|svg|pdf|amd64|arm64|\d+)$/i;
const FILE_EXT = /\.(?:[cm]?[jt]sx?|pyw?|go|rs|md|html?|jsonc?|ya?ml|txt|toml|xml|css|scss|sh|bash|ps1|c|cc|cpp|h|hpp|java|kt|rb|php|sql|wasm|gz|zip)$/i;

function isLikelyRepo(candidate: string | undefined): candidate is string {
  if (!candidate || FILE_EXT.test(candidate)) return false;
  const parts = candidate.split('/');
  if (parts.length !== 2) return false;
  const [owner, name] = parts;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,38}$/.test(owner) || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(name)) return false;
  if (/^\d+$/.test(owner) || /^\d+$/.test(name)) return false;
  if (NON_REPO_PREFIX.test(owner) || NON_REPO_SUFFIX.test(name)) return false;
  return true;
}

const MDN_STOP = new Set('the and for with how what why when does not from into can use using return value values example examples option options parameter parameters method methods property properties api docs documentation reference guide'.split(' '));

/** Look up explicit identifiers. Never turn every web search into a request to every catalog. */
export function catalogsFor(query: string): Catalog[] {
  const sites: string[] = [];
  const subject = query.replace(/(^|\s)site:([a-z0-9.-]+)(?=\s|$)/gi, (_, space, host: string) => {
    sites.push(host.toLowerCase());
    return space;
  }).trim();
  if (/\bsite:/i.test(subject) || sites.length > 1) return [];
  query = subject;
  const out: Catalog[] = [];
  const add = (label: string, host: string, api: string, lookup: Catalog['lookup']) => out.push({ label, host, api, lookup });
  const rfc = /\bRFC[\s-]*(\d{1,5})\b/i.exec(query)?.[1];
  if (rfc) add('RFC Editor', 'www.rfc-editor.org', 'www.rfc-editor.org', async load => {
    const base = `https://www.rfc-editor.org/rfc/rfc${rfc}`;
    const meta = JSON.parse((await load(base + '.json', 'application/json')).toString());
    return meta.doc_id === `RFC${rfc}` && typeof meta.title === 'string' ? [{ title: `RFC ${rfc}: ${meta.title}`, url: base + '.txt', snippet: 'RFC Editor document record' }] : [];
  });
  const pep = /\bPEP[\s-]*(\d{1,4})\b/i.exec(query)?.[1];
  if (pep) add('PEP index', 'peps.python.org', 'peps.python.org', async (load, proxy) => {
    let cached = pepIndexes.get(proxy);
    if (!cached || Date.now() - cached.at >= 86_400_000) {
      const raw = JSON.parse((await load('https://peps.python.org/api/peps.json', 'application/json')).toString()) as Record<string, { title?: string }>;
      const titles = new Map<string, string>();
      for (const [k, v] of Object.entries(raw)) {
        if (/^\d+$/.test(k) && typeof v?.title === 'string') titles.set(String(Number(k)), v.title);
      }
      cached = { at: Date.now(), titles };
      if (pepIndexes.size >= 8) pepIndexes.delete(pepIndexes.keys().next().value!);
      pepIndexes.set(proxy, cached);
    }
    const num = String(Number(pep));
    const title = cached.titles.get(num);
    if (!title) return [];
    return [{ title: `PEP ${num}: ${title}`, url: `https://peps.python.org/pep-${num.padStart(4, '0')}/`, snippet: 'Python Enhancement Proposal official record' }];
  });
  const named = /\b([a-z][\w.+-]{0,63})\(([1-9][a-z\d]*)\)/.exec(query);
  const man = /\bman\s+(?:([1-9][a-z\d]*)\s+)?([a-z][\w.+-]{0,63})\b/.exec(query);
  const cmd = named?.[1] ?? man?.[2];
  const section = named?.[2] ?? man?.[1];
  if (cmd) add('Arch manual pages', 'man.archlinux.org', 'man.archlinux.org', async load => {
    // Skip a busy mirror instead of queueing the user's other search engines behind it.
    if (Date.now() < nextManual) return [];
    nextManual = Date.now() + 2000;
    const url = `https://man.archlinux.org/man/${cmd}.${section ?? '1'}.en.txt`;
    const bytes = await load(url, 'text/plain');
    const text = bytes.toString();
    const head = text.trimStart().split('\n', 1)[0].trim();
    if (!head.toLowerCase().startsWith(`${cmd.toLowerCase()}(${section ?? '1'})`)) return [];
    rememberCatalogText(url, text, bytes.length);
    return [{ title: head, url, snippet: 'Manual shipped in an Arch Linux package' }];
  });
  const py = sites.includes('docs.python.org') || /\bpython(?:3)?\b/i.test(query) || /(?:官方文档|\b(?:stdlib|standard library)\b)/i.test(query);
  if (py && !/\bpython\s*[23]\.\d|\bpython\s*2\b/i.test(query)) add('Python documentation', 'docs.python.org', 'docs.python.org', async (load, proxy) => {
    let cached = inventories.get(proxy);
    if (!cached || Date.now() - cached.at >= 86_400_000) {
      cached = { at: Date.now(), names: inventory(await load(docs + 'objects.inv', 'application/octet-stream')) };
      if (inventories.size >= 8) inventories.delete(inventories.keys().next().value!);
      inventories.set(proxy, cached);
    }
    const hits = new Map<string, SearchResult>();
    const words = [...new Set(query.match(/\b[a-zA-Z_]\w*(?:\.\w+)*\b/g) ?? [])].slice(0, 64);
    for (const word of words) {
      if (!word.includes('.') && word !== words[0] && !/^python(?:3)?$/i.test(words[0] ?? '')) continue;
      let name = word;
      let url = cached.names.get(word);
      if (url?.includes('#module-')) {
        const children = words.filter(w => w !== word).map(w => `${word}.${w}`).filter(n => cached.names.has(n));
        if (children.length === 1) { name = children[0]; url = cached.names.get(name); }
      }
      if (url && !hits.has(url.split('#')[0])) hits.set(url.split('#')[0], { title: `Python standard library: ${name}`, url, snippet: 'Python documentation object index' });
    }
    return [...hits.values()].slice(0, 4);
  });
  const pkg = /\bnpm\s+(?:(?:install|i|view|info|package)\s+)?((?:@[a-z\d][\w.-]*\/)?[a-z\d][\w.-]*)(?![\w./@-])/i.exec(query)?.[1];
  if (pkg && !/^(?:install|i|view|info|package|run|search|publish|audit|ci|test|registry|vs|version|latest)$/i.test(pkg)) add('npm registry', 'registry.npmjs.org', 'registry.npmjs.org', async load => {
    const url = `https://registry.npmjs.org/${pkg.replace('/', '%2f')}/latest`;
    const meta = JSON.parse((await load(url, 'application/json')).toString());
    return meta.name === pkg && typeof meta.version === 'string' ? [{ title: `${pkg} ${meta.version}`, url, snippet: 'Package publisher metadata on npm' }] : [];
  });
  const project = /\bpypi\s+(?:package\s+)?([a-z\d][\w.-]*)(?=\s|$)/i.exec(query)?.[1];
  if (project && /release|version|updates|发布|版本/i.test(query) && !/^(?:latest|version|release|package)$/i.test(project)) {
    const name = project.toLowerCase().replace(/[-_.]+/g, '-');
    add('PyPI release feed', 'pypi.org', 'pypi.org', async load => {
      const feed = await load(`https://pypi.org/rss/project/${name}/releases.xml`, 'text/xml');
      const xml = new DOMParser().parseFromString(feed.toString(), 'text/xml');
      return [...xml.querySelectorAll('rss > channel > item')].slice(0, 3).flatMap(item => {
        const version = item.querySelector('title')?.textContent?.trim();
        const url = URL.parse(item.querySelector('link')?.textContent?.trim() ?? '');
        return version && /^[\w.+!-]+$/.test(version) && url?.href === `https://pypi.org/project/${name}/${version}/`
          ? [{ title: `${name} ${version}`, url: url.href, snippet: 'Publisher release on PyPI' }] : [];
      });
    });
  }
  const rustErr = /\b(E\d{4})\b/.exec(query)?.[1];
  if (rustErr && (sites.includes('doc.rust-lang.org') || /\b(?:rust|rustc|cargo|borrow|moved|mutable|immutable|lifetime|compiler|error)\b|所有权|借用|生命周期/i.test(query))) {
    add('Rust error index', 'doc.rust-lang.org', 'doc.rust-lang.org', async load => {
      const url = `https://doc.rust-lang.org/error_codes/${rustErr}.html`;
      const html = (await load(url, 'text/html')).toString('utf8');
      if (!html.includes(rustErr)) return [];
      return [{ title: `Rust compiler error ${rustErr}`, url, snippet: `Official Rust error code ${rustErr} reference` }];
    });
  }
  const mdnLocale = /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(query) ? 'ja' : /\p{Script=Han}/u.test(query) ? 'zh-CN' : 'en-US';
  const mdnHint = sites.includes('developer.mozilla.org') || /\b(?:mdn|mozilla)\b/i.test(query) ||
    /\b(?:Object|Array|Promise|Map|Set|Intl|Reflect|WeakMap|WeakSet|Symbol|Proxy)\.(?:prototype\.)?[a-zA-Z_]\w*\b|\b(?:Web\s+Locks|IntersectionObserver|MutationObserver|ResizeObserver|AbortController|Fetch\s+API|BroadcastChannel|ReadableStream)\b/.test(query);
  if (mdnHint) add('MDN Web Docs', 'developer.mozilla.org', 'developer.mozilla.org', async (load, proxy) => {
    const clean = query.replace(/\b(?:mdn|mozilla)\b/gi, ' ').replace(/\s+/g, ' ').trim();
    if (!clean) return [];
    const cacheKey = `${proxy}\n${mdnLocale}`;
    let cached = mdnIndexes.get(cacheKey);
    if (!cached || Date.now() - cached.at >= 86_400_000) {
      const raw = JSON.parse((await load(`https://developer.mozilla.org/${mdnLocale}/search-index.json`, 'application/json')).toString());
      if (!Array.isArray(raw)) return [];
      const prefix = `/${mdnLocale}/docs/`;
      const entries = raw.filter((d): d is { title: string; url: string } =>
        !!d && typeof d.title === 'string' && typeof d.url === 'string' && d.url.startsWith(prefix));
      cached = { at: Date.now(), docs: entries };
      if (mdnIndexes.size >= 8) mdnIndexes.delete(mdnIndexes.keys().next().value!);
      mdnIndexes.set(cacheKey, cached);
    }
    const cleanLower = clean.toLowerCase().replace(/\(\)/g, '');
    const tokens = [...new Set((cleanLower.match(/[\p{L}\d][\p{L}\d._:-]*/gu) ?? []).filter(t => t.length >= 2 && !MDN_STOP.has(t)))];
    if (!tokens.length) return [];
    const scored: { score: number; title: string; url: string }[] = [];
    for (const d of cached.docs) {
      const normTitle = d.title.toLowerCase().replace(/\(\)/g, '').replace(/\s+/g, ' ').trim();
      const slug = d.url.split('/').at(-1)?.toLowerCase() ?? '';
      let score = 0;
      let matched = 0;
      if (normTitle === cleanLower || normTitle === cleanLower.replace(/\s+api$/, '')) score += 12;
      const titleParts = normTitle.split(/[^a-z0-9.#_\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}-]+/u);
      for (const t of tokens) {
        const plain = t.replace(/\.prototype\./g, '.');
        if (normTitle === plain || normTitle === t) { score += 10; matched++; }
        else if ((plain.includes('.') || plain.length >= 5) && (normTitle.endsWith('.' + plain) || slug === plain.split('.').at(-1))) { score += 6; matched++; }
        else if (titleParts.includes(plain)) { score += 3; matched++; }
        else if (plain.length >= 4 && d.url.toLowerCase().includes('/' + plain)) { score += 2; matched++; }
      }
      if (score >= 6 || (tokens.length >= 2 && matched >= 2 && score >= 5)) scored.push({ score, title: d.title, url: d.url });
    }
    scored.sort((a, b) => b.score - a.score || a.url.length - b.url.length);
    return scored.slice(0, 3).map(d => ({ title: d.title, url: `https://developer.mozilla.org${d.url}`, snippet: 'MDN Web Docs reference' }));
  });
  const crate = sites.includes('crates.io') || /\b(?:crates\.io|(?:rust|cargo)\s+crates?)\b/i.test(query);
  if (crate) add('crates.io', 'crates.io', 'crates.io', async load => {
    if (Date.now() < nextCrate) return [];
    nextCrate = Date.now() + 1000;
    const clean = query.replace(/\b(?:crates\.io|rust|cargo|crates?)\b/gi, ' ').replace(/\s+/g, ' ').trim();
    if (!clean) return [];
    const terms = (clean.toLowerCase().match(/[\w-]+/g) ?? []).filter(w => w.length >= 2);
    const data = JSON.parse((await load(`https://crates.io/api/v1/crates?q=${encodeURIComponent(clean)}&per_page=5`, 'application/json')).toString());
    if (!Array.isArray(data.crates)) return [];
    return data.crates.slice(0, 4).flatMap((c: { id?: string; name?: string; description?: string; max_stable_version?: string; newest_version?: string }) => {
      if (typeof c.id !== 'string' || !/^[\w-]+$/.test(c.id)) return [];
      const hay = `${c.id} ${c.name ?? ''} ${c.description ?? ''}`.toLowerCase();
      if (terms.length && !terms.some(t => hay.includes(t))) return [];
      const ver = c.max_stable_version ?? c.newest_version ?? '';
      return [{ title: `${c.name ?? c.id}${ver ? ` ${ver}` : ''}`, url: `https://crates.io/crates/${c.id}`, snippet: c.description ?? 'Rust crate on crates.io' }];
    });
  });
  const arxivId = /\barxiv[:\s/]+(\d{4}\.\d{4,5}(?:v\d+)?)\b/i.exec(query)?.[1]
    ?? (sites.includes('arxiv.org') ? /\b(\d{4}\.\d{4,5}(?:v\d+)?)\b/.exec(query)?.[1] : undefined);
  if (arxivId) add('arXiv', 'arxiv.org', 'arxiv.org', async load => {
    // arxiv.org/robots.txt explicitly allows /abs with Crawl-delay: 15 (export.arxiv.org disallows /).
    if (Date.now() < nextArxiv) return [];
    nextArxiv = Date.now() + 15_000;
    const baseId = arxivId.replace(/v\d+$/i, '');
    const html = (await load(`https://arxiv.org/abs/${arxivId}`, 'text/html')).toString('utf8');
    if (!html.includes(baseId)) return [];
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const metaTitle = doc.querySelector('meta[name="citation_title"]')?.getAttribute('content')?.replace(/\s+/g, ' ').trim();
    const rawTitle = doc.querySelector('title')?.textContent?.replace(/^\[[^\]]+\]\s*/, '').replace(/\s+/g, ' ').trim();
    const title = metaTitle || rawTitle;
    if (!title) return [];
    const abstract = doc.querySelector('meta[name="citation_abstract"]')?.getAttribute('content')?.replace(/\s+/g, ' ').trim() ?? '';
    return [{ title, url: `https://arxiv.org/abs/${arxivId}`, snippet: abstract.slice(0, 240) || 'arXiv preprint record' }];
  });
  const hashIssue = /(?:^|\s)([a-zA-Z0-9][\w.-]*\/[a-zA-Z0-9][\w.-]*)#(\d+)(?=\s|$)/.exec(query);
  const urlRepo = /(?:https?:\/\/)?(?:www\.)?github\.com\/([a-zA-Z0-9][\w.-]*\/[a-zA-Z0-9][\w.-]*)/i.exec(query)?.[1];
  const qualifiedRepo = /\brepo:([a-zA-Z0-9][\w.-]*\/[a-zA-Z0-9][\w.-]*)/i.exec(query)?.[1];
  const bareSlash = /(?:^|\s)([a-zA-Z][\w.-]*\/[a-zA-Z][\w.-]*)(?=\s|$)/.exec(query)?.[1];
  const explicitRepo = [hashIssue?.[1], urlRepo, qualifiedRepo, bareSlash].find(isLikelyRepo);
  const issue = !!hashIssue || /\bbug report\b|缺陷报告/i.test(query) || (/\bissues?\b/i.test(query) &&
    (/\bgithub\b/i.test(query) || !!explicitRepo || /\b\w+[._]\w+|--\w|\b[a-zA-Z]*[a-z][A-Z]\w*|#\d+/.test(query)));
  if (issue || /\bgithub\b/i.test(query) || !!explicitRepo) add('GitHub', 'github.com', 'api.github.com', async load => {
    if (hashIssue && isLikelyRepo(hashIssue[1])) {
      const item = JSON.parse((await load(`https://api.github.com/repos/${hashIssue[1]}/issues/${hashIssue[2]}`, 'application/json')).toString()) as { html_url?: string; title?: string };
      const url = typeof item?.html_url === 'string' ? URL.parse(item.html_url) : null;
      if (!url || url.origin !== 'https://github.com' || typeof item.title !== 'string' || !/^\/[\w.-]+\/[\w.-]+\/(?:issues|pull)\/\d+$/.test(url.pathname)) return [];
      return [{ title: item.title, url: url.href, snippet: 'GitHub issue discussion', catalog: 'GitHub issue discussion' }];
    }
    const plain = query.replace(/(?:https?:\/\/)?(?:www\.)?github\.com\//gi, '').replace(/\brepo:/gi, '');
    const rawRepo = /\b([\w.-]+\/[\w.-]+)\b/.exec(plain)?.[1];
    const repo = isLikelyRepo(rawRepo) ? rawRepo : explicitRepo;
    const words = ((repo ? plain.replace(repo, ' ') : plain).match(/[\p{L}\d][\p{L}\d_.-]*/gu) ?? [])
      .map(w => w.replace(/^-+/, ''))
      .filter(w => w && !/^(?:GitHub|repository|repo|issues?|bug|report|on|in|for|the|a|an|of|and|with)$/i.test(w));
    if (!words.length && !repo) return [];
    if (!issue && repo && !words.length) {
      const item = JSON.parse((await load(`https://api.github.com/repos/${repo}`, 'application/json')).toString()) as { html_url?: string; full_name?: string; description?: string };
      const url = typeof item?.html_url === 'string' ? URL.parse(item.html_url) : null;
      if (!url || url.origin !== 'https://github.com' || typeof item.full_name !== 'string' || !/^\/[\w.-]+\/[\w.-]+$/.test(url.pathname)) return [];
      return [{ title: item.full_name, url: url.href, snippet: item.description || 'GitHub repository', catalog: 'GitHub repository' }];
    }
    const q = [issue ? 'is:issue' : '', repo ? `repo:${repo}` : '', ...words.slice(0, 6)].filter(Boolean).join(' ');
    const data = JSON.parse((await load(`https://api.github.com/search/${issue ? 'issues' : 'repositories'}?q=${encodeURIComponent(q)}&per_page=5`, 'application/json')).toString());
    if (!Array.isArray(data.items)) return [];
    return data.items.slice(0, 5).flatMap((item: { html_url?: string; title?: string; full_name?: string }) => {
      const title = issue ? item?.title : item?.full_name;
      if (typeof title !== 'string' || typeof item.html_url !== 'string') return [];
      const url = URL.parse(item.html_url);
      const path = issue ? /^\/[\w.-]+\/[\w.-]+\/issues\/\d+$/ : /^\/[\w.-]+\/[\w.-]+$/;
      if (url?.origin !== 'https://github.com' || url.username || url.password || url.search || url.hash || !path.test(url.pathname)) return [];
      // An unscoped issue search matches downstream bug reports too. Only promote an upstream match.
      if (issue && !repo && words[0] && !url.pathname.toLowerCase().split('/').slice(1, 3).includes(words[0].toLowerCase())) return [];
      return [{ title, url: url.href, snippet: issue ? 'GitHub issue discussion' : 'GitHub repository', catalog: issue ? 'GitHub issue discussion' : 'GitHub repository' }];
    });
  });
  return out.filter(c => !sites.length || c.host === sites[0] || c.host.endsWith('.' + sites[0])).slice(0, 2);
}
