/**
 * Thin lazy facade for code search so CLI startup and non-search turns never parse or load the SQLite FTS5 engine.
 */

export interface Hit {
  file: string;
  start: number;
  end: number;
  line: number;
  head: string;
  lines: { n: number; text: string }[];
  score: number;
  /** Compact 1-hop related implementation or test peers discovered via import / symbol / git co-change graph. */
  related?: string[];
}

export interface SearchCodeOptions {
  limit?: number;
  signal: AbortSignal;
  under?: string;
  glob?: string;
  /** Session working-set files (recently read/edited or in error stack traces) given subtle neighborhood gravity. */
  boostFiles?: string[];
  /** Soft sync time budget (ms) for cold ultra-large repos so Turn-1 look-ahead still returns Tier-0 ranked leads. */
  syncBudgetMs?: number;
  /** When true on large repos, also returns a compact structural module + central-hub summary. */
  includeRepoMap?: boolean;
}

export { splitIdentifiers } from './codeindex-identifiers';

type Engine = typeof import('./codesearch-engine');
let engine: Engine | null = null;
let loading: Promise<Engine> | null = null;

function loadEngine(): Promise<Engine> {
  if (engine) return Promise.resolve(engine);
  loading ??= import('./codesearch-engine').then((m) => {
    engine = m;
    return m;
  });
  return loading;
}

export async function searchCode(
  root: string,
  query: string,
  opts: SearchCodeOptions,
): Promise<{ hits: Hit[]; pieces: number; files: number; repoMap?: string }> {
  const m = await loadEngine();
  return m.searchCode(root, query, opts);
}

export function forgetCodeIndexes(): void {
  engine?.forgetCodeIndexes();
}

export function forgetIdleCodeIndexes(idleMs: number, now = Date.now()): number {
  return engine ? engine.forgetIdleCodeIndexes(idleMs, now) : 0;
}
