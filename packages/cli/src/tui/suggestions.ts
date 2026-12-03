import { useEffect, useRef } from 'react';
import type { Session } from '@favilla/core';
import { runRipgrep, toForward } from '@favilla/core';
import { currentToken, type Suggestion } from './editor';

export function useSuggestions(session: Session, allCommands: { name: string; detail: string }[]) {
  const files = useRef<{ at: number; list: string[] }>({ at: 0, list: [] });
  async function listFiles(): Promise<string[]> {
    if (Date.now() - files.current.at < 20_000) return files.current.list;
    const r = await runRipgrep(['--files', '--hidden', '--glob', '!.git', '--glob', '!node_modules'], session.meta.cwd, AbortSignal.timeout(5000));
    files.current = { at: Date.now(), list: r.stdout.split(/\r?\n/).filter(Boolean).map(toForward) };
    return files.current.list;
  }
  useEffect(() => {
    listFiles().catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session]);
  const suggest = (text: string, cursor: number): Suggestion[] => {
    if (text.startsWith('/') && !text.includes(' ')) {
      const q = text.toLowerCase();
      const starts = allCommands.filter((c) => c.name.startsWith(q));
      const inside = allCommands.filter((c) => !c.name.startsWith(q) && c.name.includes(q.slice(1)));
      return [...starts, ...inside].map((c) => ({ label: c.name, detail: c.detail, insert: `${c.name} ` }));
    }
    const { token } = currentToken(text, cursor);
    if (token.startsWith('@')) {
      const q = token.slice(1).toLowerCase();
      // Name matches first, then path matches, shortest first.
      const scored = files.current.list
        .map((f) => {
          const l = f.toLowerCase();
          const base = l.slice(l.lastIndexOf('/') + 1);
          return { f, s: !q ? 2 : base.startsWith(q) ? 0 : base.includes(q) ? 1 : l.includes(q) ? 2 : -1 };
        })
        .filter((x) => x.s >= 0)
        .sort((a, b) => a.s - b.s || a.f.length - b.f.length)
        .slice(0, 8);
      return scored.map(({ f }) => ({ label: f, insert: `@${f.includes(' ') ? `"${f}"` : f} ` }));
    }
    return [];
  };
  return suggest;
}
