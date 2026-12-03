/**
 * A session's name, made on this computer from the user's first message and refined once after the first turn from
 * signals the turn already produced (its criteria objective, primary file or inspected module).
 * No model is asked: the name is there the moment the message goes, and asking a provider for it would cost a request,
 * wait on a relay and send the user's words to one more place.
 */
import { attachedPart, takePasted, typedPart } from '../prompt/attached';

/** Room for a name, in Latin letters: a CJK character or an emoji takes two. About what the title bar shows. */
const ROOM = 48;

const WIDE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}　-〿＀-｠￠-￦\p{Extended_Pictographic}]/u;
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;

function width(s: string): number {
  let w = 0;
  for (const ch of s) w += WIDE.test(ch) ? 2 : 1;
  return w;
}

/** The last part of a path, without what ends the sentence around it. */
function fileName(p: string): string {
  const bare = p.replace(/^["'<(]+|["'>),.;:!?]+$/g, '').replace(/:\d+(?:-\d+)?$/, '');
  return bare.split(/[\\/]/).filter(Boolean).pop() ?? bare;
}

/** A link as the thing it points at: the repository, the page or the issue, else the site. */
function linkName(raw: string): string {
  const url = raw.replace(/[),.;:!?'"]+$/, '');
  try {
    const u = new URL(url);
    const parts = u.pathname.split('/').filter(Boolean).map((s) => decodeURIComponent(s));
    const last = parts.at(-1);
    if (last && /^\d+$/.test(last) && parts.length >= 3) return `${parts.at(-3)}#${last}`;
    if (last && !/^(?:index\.\w+|blob|tree|main|master)$/i.test(last)) return last.replace(/\.html?$/i, '');
    return u.hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

/** Strip inline emoticons/sighs ("- -", "=_=", "(´・ω・`)") so chat tone never leaks into sidebar titles. */
function stripEmoticons(s: string): string {
  return s
    .replace(/(?:^|\s)-(?:\s*-)+(?=\s|[，,。.!！?？;；:：]|$)/g, ' ')
    .replace(/(?:^|\s)(?:=_=+|T_T+|QAQ|\^_\^)(?=\s|[，,。.!！?？;；:：]|$)/gi, ' ')
    .replace(/[（(][^\w\u4e00-\u9fff]{2,14}[）)]/g, ' ');
}

/** The words as they read: no code, no markup, links and paths as names. */
function plain(text: string): string {
  return stripEmoticons(
    text
      .replace(/```[\s\S]*?(?:```|$)/g, '\n')
      .replace(/<(pasted|file|folder|element)\b[^>]*>[\s\S]*?<\/\1>/g, '\n')
      .replace(/https?:\/\/\S+/g, linkName)
      .replace(/(^|\s)@("[^"]+"|\S+)/g, (_, pre: string, p: string) => pre + fileName(p))
      .replace(/(?:[A-Za-z]:)?(?:[\\/][^\s\\/]{1,120}){2,}[\\/]?|(?<![\w.-])(?:[\w.-]{1,80}[\\/]){1,12}[\w-]{1,80}\.\w{1,8}/g, fileName)
      .replace(/`([^`\n]*)`/g, '$1')
      .replace(/(\*\*|__)(.+?)\1/g, '$2')
      .replace(/^[ \t]*(?:#+|>|[-*+]|\d+[.)])[ \t]+/gm, '')
      .replace(/^[ \t]*\/[a-z][\w-]*[ \t]+/i, ''),
  );
}

// Clauses before a comma that only set timing, status or meta-framing ("趁着后台的模型在跑，...", "这一轮我的第一个新想法是，...").
const LEAD_CLAUSE = [
  /^(?:趁着?(?:后台|现在|这会儿?|这段时间|模型)[^，,]{0,18}|等[^，,]{1,14}(?:时候|期间|空档)|while\s+(?:the\s+)?(?:background|model|job|build|test)[^,]{0,32})\s*[，,]\s*/i,
  /^(?:刚(?:刚|才)?(?:电脑|机器|系统|服务|窗口)?(?:重启|崩了?|断了?|挂了?|卡住了?)[^，,]{0,8})\s*[，,]\s*/,
  /^(?:(?:这一轮|这轮|本轮|现在)?(?:我|我们|这里|目前)?的?(?:有|想到了?)?(?:一?个|点|些)?(?:第[一二三四1-4]个)?(?:新的?)?(?:想法|脑洞|建议|需求|目标|问题|点)(?:是)?)\s*[，,]\s*/,
];

// Delegation glue ("让 OPUS 再重构优化下", "派个 6.2a(在后台) 修一下", "也派给 OPUS").
const DELEGATE_LEAD = /^(?:(?:顺便\s*)?(?:挂|派|开|用|让|叫|委派|交给)(?:一?个)?\s*(?:原生(?:的)?\s*)?(?:子代理|sub-?agent|opus(?:\s*[\d.]+)?(?:\s*high)?|claude(?:\s*code)?|6\.2\s*a(?:stra)?(?:\s*high)?|astra|sol)(?:\s*[（(][^）)]{0,28}[）)])?(?:\s*(?:在后台|后台|去|来|帮我|帮忙|再|也))*\s*)/i;
const DELEGATE_MID = /[，,]\s*(?:顺便\s*)?(?:把\s*)?(?:让|派给?|交给|委派给?)\s*(?:原生(?:的)?\s*)?(?:子代理|sub-?agent|opus(?:\s*[\d.]+)?(?:\s*high)?|claude(?:\s*code)?|6\.2\s*a(?:stra)?(?:\s*high)?|astra|sol)(?:\s*[（(][^）)]{0,28}[）)])?\s*(?:在后台|后台|去|来|再|也)*/gi;
const DELEGATE_TAIL = /\s*(?:也|再|都|一并|一起)?(?:派给|交给|委派给|外包给)\s*(?:原生(?:的)?\s*)?(?:子代理|sub-?agent|opus(?:\s*[\d.]+)?(?:\s*high)?|claude(?:\s*code)?|6\.2\s*a(?:stra)?(?:\s*high)?|astra|sol)(?:[去做搞弄处理开发优化]*)$/i;

// What people say before the request and after it. Chinese has no spaces to mark a word, so a prefix that also
// begins ordinary words (请求, 给我们, 现在的) is cut only where those words cannot follow.
const LEAD = [
  // A greeting only with its comma or stop after it, so "OK button", "Hello world" and "Next.js" stay as they are.
  /^(?:hi|hello|hey|yo|ok(?:ay)?|alright|well|first|next|quickly)(?:\s*[,!]+\s*|\.\s+|\s*$)/i,
  /^(?:please|pls|kindly|so|now|then|and|also)(?:[\s,!]+|\.\s+|$)/i,
  /^(?:can|could|would|will)\s+(?:you|u)\s+(?:please\s+)?(?:help\s+(?:me\s+)?(?:to\s+)?)?/i,
  /^(?:i(?:'d| would) like|i want|i need|i'd love)\s+(?:you\s+)?to\s+/i,
  /^(?:i(?:'d| would) like|i want|i need)\s+/i,
  /^(?:help\s+me\s+(?:to\s+)?|let'?s\s+|let us\s+|go ahead and\s+|try to\s+)/i,
  /^(?:你好|您好|嗨|哈喽|在吗|早上好|下午好|晚上好|好的|好吧|嗯|哦|诶|哎|那就|然后|接下来|另外|此外|顺便|顺道|请你|请(?![求教])|麻烦你|麻烦(?!的)|你帮我|帮我|帮忙|能不能|能否|可不可以|你能不能|你能|你可以|可以|我想让你|我想要|我想|我觉得|我需要|我希望|给我(?!们)|替我|你来|看看|看一下|瞧瞧)[\s，,。！!、:：~～]*/,
  /^(?:现在|那|好|再)[，,、\s]+/,
  DELEGATE_LEAD,
];
const TAIL = /[\s，,。.!！?？~～]*(?:谢谢(?:你|啦|了)?|多谢|thanks?(?: you)?|thx|please|pls|好了|就行|可以吗|好吗|吧|呢|吗|呀|啊|哈|哦)?[\s，,。.;；:：!！?？~～、-]*$/i;

function trimFiller(s: string): string {
  let out = stripEmoticons(s).replace(DELEGATE_MID, ' ').replace(/\s+/g, ' ').trim();
  for (let before = ''; before !== out; ) {
    before = out;
    for (const clause of LEAD_CLAUSE) {
      const rest = out.replace(clause, '').trim();
      if (rest) out = rest;
    }
    for (const lead of LEAD) out = out.replace(lead, '');
    const noDelegateTail = out.replace(DELEGATE_TAIL, '').trim();
    if (noDelegateTail) out = noDelegateTail;
    out = out.replace(TAIL, '').replace(/^[\s，,。.;；:：!！?？、-]+/, '').trim();
  }
  // When stripping delegation left a bare leading "把 " with no verb after the noun ("把设置界面，供应商这里的优化"), drop "把".
  if (/^把[^\s，,]{2,}(?:[，,]\s*[^\s，,]+)*的(?:优化|重构|改进|修复|调整|美化)$/.test(out)) {
    out = out.slice(1).replace(/\s*[，,]\s*/g, '');
  }
  return out;
}

const GENERIC_EN = new Set(
  "a an the this that these those it its it's here there me my you your we our i please pls fix check look see help continue go on do does did again keep going find out figure make sure try run into error errors issue issues bug bugs problem problems thing things stuff what what's whats why how wrong is are was be with at in on of to for and or about".split(' '),
);
const GENERIC_ZH = /这个|那个|这些|那些|这里|那里|这|那|它|上面|下面|前面|刚才|刚刚|之前|先前|按照|照着|按|照|说的|讲的|提的|讨论的|方案|计划|一下|一点|问题|报错|错误|东西|地方|部分|看看|继续|开始|推进|先|搞定|怎么|为什么|什么|回事|修复|修改|修|改|弄|做|搞|干|来|处理|解决|帮|项目|代码|文件|的|了|吗|呢|吧|是|有|个|一|把|给|在|下|再|还/g;

/** Says nothing of what the work is about: "fix it", "继续", "看看这个报错". */
export function isVague(s: string): boolean {
  const words = (s.match(/[A-Za-z][\w'.#-]*/g) ?? []).filter((w) => !GENERIC_EN.has(w.toLowerCase()));
  const han = s.replace(GENERIC_ZH, '').match(CJK) ?? [];
  return words.length === 0 && han.length < 2 && !/\d{2,}/.test(s);
}

// Sentences that talk only about starting a round, delegation rules or generic "small improvements" while the real
// subject sits in the next sentence.
const PREAMBLE_SENTENCE = [
  /^(?:基于(?:最新)?的?\s*v?[\d.]+\s*)?(?:我们|咱们)?(?:继续|先|开始)?(?:制定|讨论|规划|推进)?(?:下一步|下一阶段|这一轮|这轮|本轮)?(?:的)?(?:开发计划|计划|开发)(?:和开发)?$/i,
  /^(?:这一轮|这轮|本轮|该会话|这个会话|当前会话|这次)(?:先)?(?:不用|不使用|别用|禁止)?(?:子代理|sub-?agent)?$/i,
  /^(?:我们|咱们)?(?:先|来|继续)?(?:进行|做|搞|弄)(?:一?个|点|些)?(?:小开发|小改进|小优化|小功能|新尝试)$/i,
  /^(?:我|我们|这里)?(?:有|想到了?)(?:一?个|点|些)?(?:第一个|新的?)?(?:想法|脑洞|建议|问题)$/i,
  /^刚(?:刚|才)?(?:电脑|机器|系统|服务|窗口)(?:重启|崩|断|挂|卡住)了?$/,
];

function isPreamble(s: string): boolean {
  return PREAMBLE_SENTENCE.some((re) => re.test(s.trim()));
}

/** The first sentence that says what the work is; skips pure setup preambles when a later sentence names the work. */
function pick(typed: string): string {
  let first = '';
  let nonVague = '';
  for (const raw of plain(typed).split(/\n+|(?<=[。！？!?；;])|(?<=\.)\s+/)) {
    let s = trimFiller(raw ?? '');
    if (!s) continue;
    const colon = s.search(/[:：]/);
    if (colon > 0) {
      // A short head is a label ("Bug: …", "TypeError: …"), and the name needs what follows it.
      const head = trimFiller(s.slice(0, colon));
      if (head && !isVague(head) && !isPreamble(head) && (head.split(' ').length >= 3 || (head.match(CJK) ?? []).length >= 4)) s = head;
    }
    first ||= s;
    if (!isVague(s)) {
      nonVague ||= s;
      if (!isPreamble(s)) return s;
    }
  }
  return nonVague || first;
}

const FAILURE_LINE = /^(?:[\w$.]*(?:Error|Exception|Panic)\b|error(?:\[[\w-]+\]|\s+TS\d{4,5})?\s*:|TS\d{4,5}\s*:|fatal\s*:|panic\s*:|FAIL\b|(?:ERR|ENOENT|EACCES|EADDRINUSE)[_:\s])/;
const NOISE_LINE = /^(?:[{[\]()}.,;:=+*#_~<>|-]{1,16}|PS\s+[A-Za-z]:[^>]*>\s*|\$\s*$|>\s*$|\[?\d{4}-\d{2}-\d{2}[T\s][\d:.+-Z]+\]?\s*(?:INFO|DEBUG|TRACE)\b.*)$/i;

/** The line of a paste that names it: the error a log or a traceback ends in, or its first substantive line. */
function headline(paste: string): { line: string; file?: string } | null {
  const lines = paste
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (!lines.length) return null;
  if (/^Traceback\b/.test(lines[0] ?? '')) {
    const last = lines.findLast((l) => FAILURE_LINE.test(l));
    if (last) return { line: last.slice(0, 400) };
  }
  const tsErr = lines.find((l) => /\berror\s+TS\d{4,5}\s*:/i.test(l));
  if (tsErr) {
    const m = /^(.+?)\(\d+,\d+\):\s*(error\s+TS\d{4,5}\s*:\s*.+)$/i.exec(tsErr);
    if (m) return { line: m[2].slice(0, 400), file: fileName(m[1]) };
    return { line: tsErr.slice(0, 400) };
  }
  const fail = lines.find((l) => FAILURE_LINE.test(l));
  if (fail) return { line: fail.slice(0, 400) };
  const diff = lines.find((l) => /^diff --git a\/\S+ b\/(\S+)/.test(l));
  if (diff) {
    const target = /^diff --git a\/\S+ b\/(\S+)/.exec(diff)?.[1];
    if (target) return { line: fileName(target) };
  }
  const clean = lines
    .map((l) => l.replace(/^(?:PS\s+[A-Za-z]:[^>]*>\s*|\$\s+)/, '').trim())
    .find((l) => l && !NOISE_LINE.test(l));
  const picked = (clean ?? lines[0] ?? '').slice(0, 400);
  return picked ? { line: picked } : null;
}

/**
 * Cut to the room. Where a substantial clause ends inside it (a comma, a 、) the name stops there, whole; otherwise at
 * the last space, or between CJK characters, with an ellipsis for what is left out.
 */
function fit(s: string, room = ROOM): string {
  if (width(s) <= room) return s;
  const chars = [...s];
  let w = 0;
  let end = 0;
  let soft = 0;
  let clause = 0;
  for (; end < chars.length; end++) {
    const cw = WIDE.test(chars[end]) ? 2 : 1;
    if (w + cw > room - 1) break;
    w += cw;
    if (/[，、,;；]/.test(chars[end]) && !isVague(chars.slice(0, end).join(''))) clause = end;
    if (chars[end] === ' ') soft = end;
    else if (WIDE.test(chars[end])) soft = end + 1;
  }
  const trim = (n: number) => chars.slice(0, n).join('').replace(/[\s，,、;；:：-]+$/, '');
  if (clause && width(trim(clause)) >= room / 2) return trim(clause);
  return `${trim(soft > end / 2 ? soft : end)}…`;
}

// A sentence's first word takes a capital; a name the tools write in lower case (npm, git, vite) keeps it.
const STARTS = new Set(
  'a an the this that my our your it i we why how what when where which who can could does do did is are was should will add allow avoid build change check clean convert create debug delete explain find fix get give handle implement improve keep let list load make merge move optimize port remove rename replace review rewrite run save search send set show sort speed split stop support switch test tidy translate try turn undo update upgrade use write continue look go tell describe summarize draft plan design draw compare measure profile deploy install configure generate read open format port wire'.split(' '),
);

function finish(s: string, room = ROOM): string {
  const one = fit(s.replace(/\s+/g, ' ').trim(), room);
  return one.replace(/^([a-z][a-z']*)(?=[\s,]|$)/, (w) => (STARTS.has(w) ? w[0].toUpperCase() + w.slice(1) : w));
}

/** A name with the thing it is about after it, the name cut so that the thing still shows: "继续 · parse.ts". */
function withName(title: string, name: string): string {
  const tail = fit(name, 24);
  return `${finish(title.replace(/…$/, ''), Math.max(12, ROOM - width(tail) - 3))} · ${tail}`;
}

function unattr(s: string): string {
  return s.replace(/&lt;/g, '<').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
}

/** Extract a concise target name from a Point-to-Edit `<element>` attachment. */
function elementTarget(rest: string): string {
  const m = /<element\s+page="([^"]*)"\s+selector="([^"]*)"\s+label="([^"]*)"/.exec(rest);
  if (!m) return '';
  const page = unattr(m[1]).trim();
  const selector = unattr(m[2]).trim();
  const label = unattr(m[3]).trim();
  if (label) {
    // `pointedLabel` puts visible text before the tag/selector chip; keep the concise visible name or selector.
    const clean = label.replace(/\s+[a-z0-9#._-]+$/i, '').trim() || label;
    return clean;
  }
  if (selector) return selector.split(/\s+/).pop() ?? selector;
  return page ? fileName(page) : '';
}

// Words that point at something outside the sentence: "How is this built? <link>".
const POINTS = /\b(?:this|that|these|those|it|here)\b|这|那|它/i;

/**
 * The name for a session whose first message is `text`. `vague` says the name tells little of the work, so the end
 * of the first turn may refine it from the turn's objective or primary file.
 */
export function sessionTitle(text: string): { title: string; vague: boolean } {
  // The name comes from the start of the message: a long one is read no further than this.
  const head = typedPart(text).slice(0, 4000);
  const typed = pick(head);
  const rest = attachedPart(text);
  const pastes = takePasted(text).pastes;
  const files = [...rest.matchAll(/<(?:file|folder) path="([^"]+)"/g)].map((m) => fileName(m[1]));
  const pointed = elementTarget(rest);
  if (typed && !isVague(typed) && !isPreamble(typed)) {
    // Point-to-Edit explicitly targets a clicked preview element; attach its label when the words didn't name it.
    if (pointed && !typed.includes(pointed) && width(typed) <= 28) {
      return { title: withName(typed, pointed), vague: false };
    }
    // A sentence that points at a link it does not name gets the link's name after it.
    const url = head.match(/https?:\/\/\S+/)?.[0];
    const link = url && linkName(url);
    if (link && !typed.includes(link) && POINTS.test(typed)) return { title: withName(typed, link), vague: false };
    return { title: finish(typed), vague: false };
  }
  const paste = pastes.map(headline).find((h): h is { line: string; file?: string } => Boolean(h?.line));
  if (paste) {
    const lineTitle = trimFiller(plain(paste.line)) || paste.line;
    return { title: paste.file ? withName(lineTitle, paste.file) : finish(lineTitle), vague: false };
  }
  const target = files[0] || pointed;
  if (target && typed) return { title: withName(typed, target), vague: false };
  if (target) return { title: finish(target), vague: false };
  // A message with neither clear words nor attachments (e.g. "fix it", "继续", or an image alone): Turn 1 refines it.
  return { title: typed ? finish(typed) : '', vague: true };
}

/** Rank a path so domain implementation/docs/media files win over lockfiles, package manifests, tests and barrels. */
function fileRank(p: string): number {
  const norm = p.replace(/\\/g, '/');
  const base = fileName(norm);
  if (/^(?:package\.json|pnpm-lock\.yaml|package-lock\.json|yarn\.lock|bun\.lockb?|tsconfig(?:\.[\w-]+)?\.json|\.gitignore|AGENTS\.md|CLAUDE\.md|SKILL\.md)$/i.test(base)) {
    return -3;
  }
  if (/\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(base) || /(?:^|\/)(?:test|tests|__tests__)\//i.test(norm) || /^i18n\.[cm]?[jt]sx?$/i.test(base)) {
    return -2;
  }
  if (/^index\.[cm]?[jt]sx?$/i.test(base) || /^README(?:\.[\w-]+)?\.md$/i.test(base)) {
    return -1;
  }
  return 0;
}

/** Pick the primary domain file from a list of touched or inspected paths, preserving original order on ties. */
export function pickPrimaryFile(files: string[]): string {
  let best = '';
  let bestScore = -Infinity;
  for (const f of files) {
    if (!f) continue;
    const s = fileRank(f);
    if (s > bestScore) {
      bestScore = s;
      best = f;
    }
  }
  return best || files[0] || '';
}

/** A vague name with the file the first turn worked on after it: "继续 · parse.ts". */
export function titleWithFile(title: string, file: string): string {
  const name = fileName(file);
  if (!title.trim()) return finish(name);
  return withName(title, name);
}

function firstReplyHeading(replyText: string): string {
  for (const line of replyText.split('\n')) {
    const m = /^\s*#{1,3}\s+(.+?)\s*$/.exec(line);
    if (m) {
      const cleaned = trimFiller(plain(m[1]));
      if (cleaned && !isVague(cleaned)) return cleaned;
    }
  }
  return '';
}

export interface RefineTurnTitleInput {
  current: string;
  vague: boolean;
  objective?: string;
  changedFiles?: string[];
  readFiles?: string[];
  replyText?: string;
}

/**
 * Zero-model post-Turn-1 refinement for vague or image-only openings, using signals the turn already produced:
 * 1. `criteria` objective when the model set one on Turn 1;
 * 2. Primary domain file modified during Turn 1 (preferring real modules over package.json / tests / barrels);
 * 3. Primary domain file inspected via `read` on read-only investigation turns;
 * 4. Assistant's first clear heading when the user sent an image alone with no text and no file reads/writes.
 */
export function refineTurnTitle(input: RefineTurnTitleInput): string | null {
  if (!input.vague) return null;
  const obj = input.objective ? trimFiller(plain(input.objective)) : '';
  if (obj && !isVague(obj)) return finish(obj);

  const changed = (input.changedFiles ?? []).filter(Boolean);
  if (changed.length) {
    const primary = pickPrimaryFile(changed);
    if (primary) return titleWithFile(input.current, primary);
  }

  const reads = (input.readFiles ?? []).filter((p) => {
    const norm = p.replace(/\\/g, '/');
    const base = fileName(norm);
    if (!base || !base.includes('.')) return false;
    if (norm.includes('.favilla/') || norm.includes('/skills/') || /^(?:SKILL|AGENTS|CLAUDE)\.md$/i.test(base)) return false;
    return fileRank(norm) >= -2;
  });
  if (reads.length) {
    const primary = pickPrimaryFile(reads);
    if (primary) return titleWithFile(input.current, primary);
  }

  if (!input.current.trim() && input.replyText) {
    const heading = firstReplyHeading(input.replyText);
    if (heading) return finish(heading);
  }

  return null;
}
