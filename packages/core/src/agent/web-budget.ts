import type { Message, ToolResultPart, WebRead } from '../types';
import { fullContent, fullText, parseDisplay } from '../store/pack';
import type { BlobStore } from '../store/blobs';

const soft = 'If read primary sources already answer the core question, stop and answer in this step without opening more pages for edge details or source internals.';
export const partialDelivery = 'Report verified parts with their source URLs; if any requested part remains unverified, state what evidence is missing rather than guessing.';
export const finalWebNote = `Search step limit reached. Do not request any more search or fetch tools. Answer now using only the tool text already read above: state verified conclusions with source URLs, and mark unverified parts plainly.\n${partialDelivery}`;

function extractUrls(text: string): { url: string; backticked: boolean }[] {
  const codeSpans: [number, number][] = [];
  for (const m of text.matchAll(/`[^`\n]+`/g)) codeSpans.push([m.index, m.index + m[0].length]);
  const out: { url: string; backticked: boolean }[] = [];
  for (const m of text.matchAll(/https?:\/\/[^\s<>[\]"'`，。）】；：`]+/g)) {
    let s = m[0], depth = 0, cut = s.length;
    for (let i = 0; i < s.length; i++) {
      if (s[i] === '(') depth++;
      else if (s[i] === ')' && --depth < 0) { cut = i; break; }
    }
    s = s.slice(0, cut).replace(/[.,;:'"!?]+$/, '');
    if (!/^https?:\/\/[a-z0-9.-]+\.[a-z]{2,}/i.test(s)) continue;
    const end = m.index + s.length;
    const backticked = codeSpans.some(([a, b]) => m.index >= a && end <= b);
    out.push({ url: s, backticked });
  }
  return out;
}

function normUrlVariants(raw: string): string[] {
  const s = raw.replace(/^http:\/\//i, 'https://').split('#', 1)[0].replace(/\/+$/, '');
  const out = [s];
  const ghBlob = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/blob\/(.+)$/i.exec(s);
  if (ghBlob) out.push(`https://raw.githubusercontent.com/${ghBlob[1]}/${ghBlob[2]}`);
  const ghRaw = /^https:\/\/raw\.githubusercontent\.com\/([^/]+\/[^/]+)\/(.+)$/i.exec(s);
  if (ghRaw) out.push(`https://github.com/${ghRaw[1]}/blob/${ghRaw[2]}`);
  for (const x of [...out]) {
    const noWww = x.replace(/^https:\/\/www\./i, 'https://');
    if (noWww !== x) out.push(noWww);
  }
  return [...new Set(out)];
}

/** Return cited external URLs in `answer` that never appeared in user messages or read tool outputs. */
export function unverifiedCitedUrls(answer: string, messages: Message[], blobs?: BlobStore): string[] {
  const seen = new Set<string>();
  const seenHosts = new Set<string>();
  const addUrl = (u?: string) => { if (u) for (const v of normUrlVariants(u)) seen.add(v); };
  const addHost = (h?: string) => { if (h) seenHosts.add(h.toLowerCase().replace(/^www\./, '')); };
  for (const m of messages) {
    for (const p of m.parts) {
      if (m.role === 'user' && p.type === 'text' && !p.synthetic) {
        for (const { url } of extractUrls(fullText(p, blobs))) addUrl(url);
      } else if (p.type === 'tool_result' && !p.isError) {
        const text = blobs ? fullContent(p, blobs) : p.content;
        for (const { url } of extractUrls(text)) addUrl(url);
        for (const h of text.matchAll(/\b[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+\.[a-z]{2,}\b/gi)) addHost(h[0]);
        const disp = p.display ?? (p.displayBlob && blobs ? parseDisplay(blobs.text(p.displayBlob)) : undefined);
        if (disp?.kind === 'web') {
          addUrl(disp.url);
          addUrl(disp.read?.url);
        } else if (disp?.kind === 'links') {
          for (const hit of disp.results) {
            addUrl(hit.url);
            addUrl(hit.read?.url);
          }
        }
      }
    }
  }
  const prose = answer.replace(/```[\s\S]*?```/g, ' ');
  const bad = new Set<string>();
  for (const { url, backticked } of extractUrls(prose)) {
    if (normUrlVariants(url).some(v => seen.has(v))) continue;
    const host = URL.parse(url)?.hostname.toLowerCase().replace(/^www\./, '');
    if (backticked && host && seenHosts.has(host)) continue;
    bad.add(url);
  }
  return [...bad];
}

/** Only reserve a pure writing step for turns spent entirely on web research. */
export class WebBudget {
  private research = false;
  private mixed = false;
  private idle = 0;
  private urls = new Set<string>();
  private fragments = new Set<string>();
  private leads = new Set<string>();

  webOnly() { return this.research && !this.mixed; }
  final(remaining: number) { return remaining === 1 && this.research && !this.mixed; }

  observe(webOnly: boolean, results: ToolResultPart[], remaining: number): string | undefined {
    if (!webOnly) this.mixed = true;
    if (this.mixed) return;
    this.research = true;
    let fresh = false;
    const observe = (r?: WebRead) => {
      if (!r) return;
      const parts = [...r.ranges.map(pair => pair.join(':')), ...(r.excerpts ?? []), ...(r.summary ? [JSON.stringify(r.summary)] : [])];
      if (parts.length) this.urls.add(r.url);
      for (const part of parts) {
        const key = `${r.url}\n${r.digest}\n${part}`;
        if (!this.fragments.has(key)) fresh = true;
        this.fragments.add(key);
      }
    };
    for (const r of results) {
      if (r.isError) continue;
      if (r.display?.kind === 'web') observe(r.display.read);
      if (r.display?.kind === 'links') for (const hit of r.display.results) {
        if (!this.leads.has(hit.url)) fresh = true;
        this.leads.add(hit.url);
        observe(hit.read);
      }
    }
    this.idle = fresh ? 0 : this.idle + 1;
    if (remaining > 1 && (remaining === 2 || this.idle === 2)) return `${soft}\n${partialDelivery}\n${JSON.stringify({ remainingSteps: remaining, urls: [...this.urls] })}`;
  }
}
