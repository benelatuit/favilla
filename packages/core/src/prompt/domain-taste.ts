export type DomainWorld = 'instrument-tech' | 'craft-atelier' | 'editorial-press' | 'stage-culture' | 'consumer-warm';

const TECH =
  /\b(?:cli|sdk|api|ide|devops|deploy\w*|docker|kubernetes|k8s|rust|golang|compiler|debugger|profiler|proxy|vpn|clash|wireguard|latency|packet|firewall|security|audit|siem|telemetry|observability|grafana|prometheus|logs?|metrics|terminal|shell|sql|database|postgres|redis|quant|trading|order[- ]?book|backtest\w*|ticker|portfolio risk|analytics|pipeline|git|ci\/cd|benchmark\w*)\b|代理|节点|延迟|分流|抓包|网卡|终端|命令行|编译器|监控|运维|日志|告警|数据库|量化|行情|盘口|K线|风控|安全|防火墙|算力|集群/i;

const ATELIER =
  /\b(?:tea|matcha|coffee|roast\w*|bakery|bread|pastry|bistro|restaurant|dining|wine|vineyard|brewery|ceramics?|pottery|kiln|woodwork\w*|carpentry|timber|furniture|watch(?:es|making)?|horology|leather|tailor\w*|linen|botanical|florist|garden|herbarium|apothecar\w*|perfume|fragrance|hotel|ryokan|architecture|interior|craft|artisan\w*)\b|茶|抹茶|茶室|咖啡|烘焙|面包|甜点|料理|餐馆|酒庄|精酿|陶器|瓷|窑|木工|家具|腕表|钟表|皮具|裁缝|植物|花店|草本|香氛|旅馆|民宿|建筑|手作|工坊/i;

const EDITORIAL =
  /\b(?:essays?|magazine|journal|newspaper|monograph|press|publish\w*|book(?:s|shop|store)?|library|archive|museum|curat\w*|syllabus|course|lecture|research|paper|chronicle|anthology|poetry|literature|law|legal|manifesto|annual report|letterpress|typography)\b|杂志|期刊|专栏|随笔|出版|书店|书目|图书馆|档案|文献|博物馆|策展|课程|讲义|学术|论文|年报|诗集|文学|活字|排版/i;

const STAGE =
  /\b(?:album|vinyl|tracklist|band|concert|tour|festival|gig|dj|synth\w*|drum machine|sequencer|cinema|film|trailer|screening|theatre|stage|fashion|runway|lookbook|streetwear|skate|zine|poster|exhibition|gallery|biennale|arcade|game|indie game|rhythm)\b|专辑|黑胶|乐队|演出|音乐节|巡演|合成器|鼓机|电影|放映|剧场|舞台|时装|秀场|街头|潮牌|海报|展览|画廊|街机|游戏|音游/i;

const CONSUMER =
  /\b(?:habit\w*|pomodoro|meditat\w*|mindful\w*|sleep|workout|fitness|yoga|recipe\w*|meal[- ]?prep|grocery|family|kids?|children|baby|pet|vet|diary|mood|flashcards?|vocab\w*|wedding|gift|travel planner)\b|习惯|打卡|番茄钟|冥想|睡眠|健身|瑜伽|食谱|买菜|家庭|儿童|绘本|宠物|日记|心情|背单词|婚礼|礼物|旅行计划/i;

/**
 * Infers the cultural/functional world of a request embedded in `seed` (`"${sessionId}:${text}"`).
 * Returns `null` on short/synthetic seeds (`"seed-0"`, `"session-a"`, `"hue-12"`) so baseline distribution
 * invariants stay untouched, and activates only when actual user words name a recognizable domain.
 */
export function inferDomainWorld(seed: string): DomainWorld | null {
  const colon = seed.indexOf(':');
  const body = (colon >= 0 ? seed.slice(colon + 1) : seed).trim();
  if (body.length < 6 || /^(?:seed|hue|fit|session)-[\w-]+$/i.test(body)) return null;
  const scores: [DomainWorld, number][] = [
    ['instrument-tech', (body.match(new RegExp(TECH.source, 'gi')) ?? []).length],
    ['craft-atelier', (body.match(new RegExp(ATELIER.source, 'gi')) ?? []).length],
    ['editorial-press', (body.match(new RegExp(EDITORIAL.source, 'gi')) ?? []).length],
    ['stage-culture', (body.match(new RegExp(STAGE.source, 'gi')) ?? []).length],
    ['consumer-warm', (body.match(new RegExp(CONSUMER.source, 'gi')) ?? []).length],
  ];
  scores.sort((a, b) => b[1] - a[1]);
  return scores[0][1] > 0 ? scores[0][0] : null;
}

const DIRECTION_WORLDS: Record<DomainWorld, string[]> = {
  'instrument-tech': ['quiet-instrument', 'product-performs', 'specimen-catalogue', 'contact-sheet', 'dark-room', 'editorial-report'],
  'craft-atelier': ['place-carries-it', 'page-is-the-object', 'uneven-photographs', 'split-stage', 'hero-object', 'quiet-instrument'],
  'editorial-press': ['editorial-report', 'page-is-the-object', 'sentence-as-layout', 'specimen-catalogue', 'type-only-statement', 'split-stage'],
  'stage-culture': ['name-as-monument', 'pinned-poster', 'dark-room', 'borrowed-category', 'one-motif', 'sentence-as-layout', 'hero-object'],
  'consumer-warm': ['one-motif', 'sentence-as-layout', 'product-performs', 'hero-object', 'split-stage', 'uneven-photographs'],
};

const APP_WORLDS: Record<DomainWorld, string[]> = {
  'instrument-tech': ['data-terminal', 'achromatic-ledger', 'true-black-flat', 'framed-sheet'],
  'craft-atelier': ['framed-sheet', 'editorial-greeting', 'achromatic-ledger', 'accent-ladder'],
  'editorial-press': ['framed-sheet', 'achromatic-ledger', 'editorial-greeting'],
  'stage-culture': ['true-black-flat', 'data-terminal', 'accent-ladder', 'achromatic-ledger'],
  'consumer-warm': ['framed-sheet', 'pastel-consumer', 'editorial-greeting', 'accent-ladder'],
};

/** Avoid dealing hyper-saturated full-bleed `bg` colours that immediately conflict with `vividGround <= 20%`. */
export function hasVividGround(hex: string): boolean {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex.trim());
  if (!m) return false;
  const [r, g, b] = [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)];
  const mx = Math.max(r, g, b) / 255;
  const mn = Math.min(r, g, b) / 255;
  const l = (mx + mn) / 2;
  const s = mx === mn ? 0 : (mx - mn) / (1 - Math.abs(2 * l - 1));
  return s > 0.48 && l > 0.2 && l < 0.8;
}

export function filterDirectionsForWorld<T extends { id: string }>(list: T[], world: DomainWorld | null): T[] {
  if (!world) return list;
  const allow = new Set(DIRECTION_WORLDS[world]);
  const hit = list.filter((d) => allow.has(d.id));
  return hit.length >= 3 ? hit : list;
}

export function filterPalettesForWorld<T extends { bg: string; tags: string[] }>(list: T[], world: DomainWorld | null): T[] {
  if (!world) return list;
  const calm = list.filter((p) => !hasVividGround(p.bg));
  const base = calm.length ? calm : list;
  const preferTags: Record<DomainWorld, string[]> = {
    'instrument-tech': ['dark-neutral', 'light-neutral', 'mono-accent'],
    'craft-atelier': ['earth', 'photographic-neutral', 'two-tone', 'light-neutral'],
    'editorial-press': ['light-neutral', 'two-tone', 'mono-accent'],
    'stage-culture': ['dark-neutral', 'two-tone', 'mono-accent'],
    'consumer-warm': ['light-neutral', 'two-tone', 'earth'],
  };
  const tags = new Set(preferTags[world]);
  const hit = base.filter((p) => p.tags.some((t) => tags.has(t)));
  return hit.length ? hit : base;
}

export function filterAppStylesForWorld<T extends { id: string }>(list: T[], world: DomainWorld | null): T[] {
  if (!world) return list;
  const allow = new Set(APP_WORLDS[world]);
  const hit = list.filter((s) => allow.has(s.id));
  return hit.length >= 2 ? hit : list;
}

export function domainCraftCue(world: DomainWorld | null): string {
  switch (world) {
    case 'instrument-tech':
      return 'Insider craft cue: treat chrome like a calibrated instrument — strict `tabular-nums` alignment, zero layout shift on live state updates, keyboard-first ergonomics, and quiet monochrome idle state where colour marks only active signal or anomaly.';
    case 'craft-atelier':
      return 'Insider craft cue: let material warmth lead — paper/mineral/timber neutrals, unhurried asymmetric negative space, sensory domain copy (roast, glaze, weave, vintage), and fine hairline divisions instead of SaaS boxes.';
    case 'editorial-press':
      return 'Insider craft cue: set type like print — disciplined 58–68ch reading measure, optical margin alignment, crisp typographic hierarchy (weight/italic/size over badges), and footnotes, index rules, or specimen captions in place of cards.';
    case 'stage-culture':
      return 'Insider craft cue: commit to poster/stage tension — fearless display-to-caption scale contrast, rhythmic silence around focal art or controls, tactile direct manipulation, and zero corporate dashboard chrome.';
    case 'consumer-warm':
      return 'Insider craft cue: keep everyday ritual effortless — immediate primary action on open, calm humane microcopy, clear progress/completion feedback without gamified badge clutter, and thumb-friendly mobile rhythm.';
    default:
      return '';
  }
}
