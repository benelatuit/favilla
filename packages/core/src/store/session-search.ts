import type { Message } from '../types';
import type { BlobStore } from './blobs';

export async function messageSnippet(m: Message, needle: string, blobs: BlobStore): Promise<string | undefined> {
  if (m.origin === 'harness') return;
  for (const p of m.parts) {
    if (p.type !== 'text') continue;
    const summary = m.origin === 'compaction';
    const said = !summary && p.said !== undefined;
    if (!summary && !said && (p.synthetic || m.origin === 'tool')) continue;
    const blob = said ? p.saidBlob : p.textBlob;
    let text = said ? p.said! : p.text;
    if (blob) text = (await blobs.getAsync(blob))?.toString('utf8') ?? text;
    if (summary) text = /<summary>([\s\S]*?)<\/summary>/i.exec(text)?.[1] ?? '';
    text = text.replace(/<harness-note\b[^>]*>[\s\S]*?(?:<\/harness-note>|$)/gi, ' ').trim();
    const at = text.toLowerCase().indexOf(needle);
    if (at < 0) continue;
    const start = Math.max(0, Math.min(at - 30, text.length - 90));
    return text.slice(start, start + 90).replace(/\s+/g, ' ').trim();
  }
}
