import { dim, paint } from './theme';
import { renderMarkdown } from './markdown';
import { t } from './i18n';
import { clip } from './text';
import { tail } from './stream';

interface StreamPart {
  kind: 'text' | 'reasoning' | 'tool';
  text: string;
  name?: string;
  /** Characters of the text already printed to the scrollback. */
  done: number;
}

/** The reply being written: printed block by block as each settles, the rest drawn live. */
export interface Stream {
  id: string;
  parts: Map<number, StreamPart>;
  /** Reasoning parts already printed (folded) ahead of the first printed text. */
  reasoningShown: number;
  printed: boolean;
}
/** The file a tool call is writing, the command it runs or what it looks for, read from its arguments as they stream. */
function streamingArg(json: string): string {
  const m = /"(?:path|file_path|filePath|command|pattern|query|url|description|objective)"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(json);
  return m ? m[1].replace(/\\n/g, ' ').replace(/\\"/g, '"').replace(/\\\\/g, '\\') : '';
}
/** The part of the reply not printed yet: reasoning as a short running line, text as markdown, tool calls as they are written. */
export function renderLive(s: Stream | null, width: number, maxRows: number): string {
  if (!s) return '';
  const out: string[] = [];
  let i = 0;
  for (const [, p] of [...s.parts.entries()].sort((a, b) => a[0] - b[0])) {
    if (p.kind === 'reasoning') {
      if (i++ < s.reasoningShown || !p.text.trim()) continue;
      const flat = p.text.replace(/\s+/g, ' ').trim();
      const maxFlat = Math.max(20, width - 4);
      out.push(dim(paint('muted', `✻ ${flat.length > maxFlat ? `…${flat.slice(-(maxFlat - 2))}` : flat}`)));
    } else if (p.kind === 'text') {
      const rest = p.text.slice(p.done);
      if (rest.trim()) out.push(renderMarkdown(rest, width));
    } else if (p.kind === 'tool') out.push(paint('faint', `◌ ${p.name ?? 'tool'} ${clip(streamingArg(p.text), Math.max(10, width - 20))}`));
  }
  return tail(out.filter(Boolean).join('\n\n'), maxRows, (n) => paint('faint', t('… {n} lines above, printed in full when this part is done', { n })));
}
