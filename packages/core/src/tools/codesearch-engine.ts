/**
 * Search code by what it does, scaled to large repositories:
 * 1. Disk-backed incremental SQLite FTS5 index (zero external deps via Node 24 `node:sqlite`) with git-aware sync.
 * 2. Multi-signal ranking: BM25 over path / definition head / body, identifier compounds, file-role weighting
 *    (downweighting tests, docs, and .github/example metadata unless explicitly requested), test-to-impl and doc-to-impl
 *    bridges, lightweight import + rare-symbol reference diffusion, and past-only (`<= HEAD`) git co-change / commit bridge.
 * 3. Compact 1-hop related file hints on top hits so callers can jump directly to siblings without exploratory rounds.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  closeAllCodeIndexes,
  closeIdleCodeIndexes,
  codeTerms,
  extractQuerySignals,
  openCodeIndex,
  ROLE_DOC,
  ROLE_IMPL,
  ROLE_META,
  ROLE_TEST,
  splitIdentifiers,
  type CodeIndexHandle,
  type FileRole,
  type StoredPiece,
} from './codeindex';

export { splitIdentifiers };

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
  syncBudgetMs?: number;
  includeRepoMap?: boolean;
}

/** Serialize sync per DB handle so concurrent searches never overlap SQLite write transactions. */
const syncLocks = new Map<string, Promise<void>>();

async function syncSerialized(
  handle: CodeIndexHandle,
  signal: AbortSignal,
  opts?: { queryHint?: string; budgetMs?: number },
): Promise<void> {
  const prev = syncLocks.get(handle.dbPath);
  if (prev) {
    try {
      await prev;
    } catch {
      // Previous sync aborted/failed; proceed with fresh attempt.
    }
  }
  const run = handle.sync(signal, opts).finally(() => {
    if (syncLocks.get(handle.dbPath) === run) syncLocks.delete(handle.dbPath);
  });
  syncLocks.set(handle.dbPath, run);
  await run;
}

function globToRegex(glob: string): RegExp | null {
  const g = glob.trim().replace(/\\/g, '/');
  if (!g) return null;
  const body = g
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '(?:.+/)?')
    .replace(/\*\*/g, '.*')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]');
  return new RegExp(g.includes('/') ? `^${body}$` : `(?:^|/)${body}$`, 'i');
}

function roleWeight(role: FileRole, intent: { test: boolean; doc: boolean; meta: boolean }): number {
  if (role === ROLE_IMPL) return 1.0;
  if (role === ROLE_TEST) return intent.test ? 1.0 : 0.42;
  if (role === ROLE_DOC) return intent.doc ? 0.95 : 0.3;
  return intent.meta ? 0.85 : 0.12;
}

function extractBodyIdents(text: string, cap: number, exclude?: Set<string>): Set<string> {
  const seen = new Set<string>();
  const re = /\b[A-Za-z_][A-Za-z0-9_]{3,40}\b/g;
  let m: RegExpExecArray | null;
  while (seen.size < cap && (m = re.exec(text)) !== null) {
    const id = m[0].toLowerCase();
    if (!exclude?.has(id)) seen.add(id);
  }
  return seen;
}

function pickLines(
  lines: string[],
  start: number,
  end: number,
  def: number,
  querySet: Set<string>,
  exacts: string[],
): { n: number; text: string }[] {
  const s0 = Math.max(0, start - 1);
  const e0 = Math.min(lines.length, end);
  const d0 = Math.min(lines.length - 1, Math.max(0, def - 1));
  const picked = new Set<number>();
  if (lines.length > 0) picked.add(d0);

  const scored: { i: number; hits: number }[] = [];
  for (let i = s0; i < e0; i++) {
    const line = lines[i];
    if (!line) continue;
    const lower = line.toLowerCase();
    let hits = 0;
    for (const ex of exacts) {
      if (lower.includes(ex)) hits += 3;
    }
    const toks = codeTerms(line, 40);
    const seen = new Set<string>();
    for (const t of toks) {
      if (querySet.has(t) && !seen.has(t)) {
        seen.add(t);
        hits++;
      }
    }
    if (hits > 0) scored.push({ i, hits });
  }
  scored.sort((a, b) => b.hits - a.hits || a.i - b.i);
  for (const s of scored.slice(0, 5)) picked.add(s.i);
  return [...picked]
    .sort((a, b) => a - b)
    .slice(0, 6)
    .map((i) => ({ n: i + 1, text: (lines[i] ?? '').slice(0, 200) }));
}

export async function searchCode(
  root: string,
  query: string,
  o: SearchCodeOptions,
): Promise<{ hits: Hit[]; pieces: number; files: number; repoMap?: string }> {
  const handle = await openCodeIndex(root);
  await syncSerialized(handle, o.signal, { queryHint: query, budgetMs: o.syncBudgetMs });
  const { files: fileCount, pieces: pieceCount } = handle.counts();
  const repoMap = o.includeRepoMap && fileCount >= 60 ? handle.buildRepoMap({ subdir: o.under, maxDirs: 7, maxHubs: 5 }) : undefined;
  if (pieceCount === 0) return { hits: [], pieces: 0, files: fileCount, ...(repoMap ? { repoMap } : {}) };

  const signals = extractQuerySignals(query);
  if (signals.allTerms.length === 0 && signals.compounds.length === 0) {
    return { hits: [], pieces: pieceCount, files: fileCount, ...(repoMap ? { repoMap } : {}) };
  }

  const under = o.under ? o.under.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') : undefined;
  const globRe = o.glob ? globToRegex(o.glob) : null;
  const passesFilter = (f: string): boolean => {
    if (under && f !== under && !f.startsWith(`${under}/`)) return false;
    if (globRe && !globRe.test(f)) return false;
    return true;
  };

  // Compute piece-level document frequencies so rare technical terms are never truncated or drowned by common words.
  const candTerms = [...new Set([...signals.highTerms, ...signals.compounds, ...signals.allTerms])].slice(0, 60);
  const termDf = handle.getTermPieceCounts(candTerms);
  const highSet = new Set([...signals.highTerms, ...signals.compounds]);
  const acronymSet = new Set(signals.acronyms);
  const presentTerms = candTerms.filter((t) => (termDf.get(t) ?? 0) > 0);
  const rareCap = Math.max(25, Math.floor(pieceCount * 0.04));
  const commonCap = Math.max(40, Math.floor(pieceCount * 0.35));

  // Order by specificity (rarest non-zero DF first, keeping high-signal terms prioritized) before capping.
  const rankedTerms = [...presentTerms].sort((a, b) => {
    const ha = highSet.has(a) ? 0 : 1;
    const hb = highSet.has(b) ? 0 : 1;
    if (ha !== hb) return ha - hb;
    return (termDf.get(a) ?? 0) - (termDf.get(b) ?? 0);
  });
  const broadTerms = (rankedTerms.length > 0 ? rankedTerms : candTerms).slice(0, 24);
  const broad = handle.searchFts(broadTerms, 240, under);

  // Focused query: explicit high-signal terms (excluding ubiquitous repo words) + top rarest content terms.
  const rareTerms = presentTerms
    .filter((t) => !highSet.has(t) && (termDf.get(t) ?? 0) <= rareCap)
    .sort((a, b) => (termDf.get(a) ?? 0) - (termDf.get(b) ?? 0))
    .slice(0, 6);
  const focusedTerms = [
    ...new Set([
      ...signals.highTerms.filter((t) => {
        const df = termDf.get(t) ?? 0;
        return df > 0 && df <= commonCap;
      }),
      ...signals.compounds.filter((t) => (termDf.get(t) ?? 0) > 0),
      ...rareTerms,
    ]),
  ].slice(0, 14);
  const focused = focusedTerms.length > 0 ? handle.searchFts(focusedTerms, 110, under) : [];

  interface Candidate { piece: StoredPiece; score: number; coveredTerms: Set<string> }
  const pieceMap = new Map<number, Candidate>();
  const addPiece = (p: StoredPiece, s: number) => {
    if (!passesFilter(p.file)) return;
    const prev = pieceMap.get(p.id);
    if (prev) prev.score += s;
    else pieceMap.set(p.id, { piece: p, score: s, coveredTerms: new Set() });
  };
  for (const p of broad) addPiece(p, p.bm25);
  for (const p of focused) addPiece(p, p.bm25 * 0.72);

  const queryTermSet = new Set([...signals.allTerms, ...signals.highTerms, ...signals.compounds]);
  const symCandidates = [...new Set([...signals.exactStrings.map((s) => s.replace(/^.*[/.\s]/, '')), ...signals.highTerms, ...signals.compounds])];
  const symExactSet = new Set(symCandidates.flatMap(s => [s.toLowerCase(), s.toLowerCase().replace(/[^a-z0-9_]/g, '')]).filter(s => s.length >= 3));
  const scorePiece = (entry: Candidate) => {
    const fileLow = entry.piece.file.toLowerCase();
    const headLow = entry.piece.head.toLowerCase();
    const sym = entry.piece.sym.toLowerCase();
    if (sym && (symExactSet.has(sym) || symExactSet.has(sym.replace(/_/g, '')))) entry.score *= 1.55;
    let exactHits = 0;
    for (const ex of signals.exactStrings) {
      if (fileLow.includes(ex) || headLow.includes(ex)) exactHits++;
    }
    if (exactHits > 0) entry.score *= 1 + Math.min(0.8, 0.35 * exactHits);
    let compoundBoost = 1;
    for (const comp of signals.compounds) {
      if (headLow.includes(comp)) compoundBoost = 1.55;
      else if (fileLow.includes(comp)) compoundBoost = Math.max(compoundBoost, 1.45);
      else continue;
      entry.coveredTerms.add(comp);
    }
    entry.score *= compoundBoost;
    // Separate signature-head coverage from file-path coverage so multi-term functions inside large files
    // (e.g. GetRateLimitCategory matching rate+limit+category) beat 1-term functions in the same file.
    const headToks = new Set(codeTerms(entry.piece.head, 40));
    const pathToks = new Set(codeTerms(entry.piece.file, 40));
    let headCovered = 0;
    let headRareCovered = 0;
    for (const t of headToks) {
      if (queryTermSet.has(t)) {
        headCovered++;
        if ((termDf.get(t) ?? 0) <= rareCap) headRareCovered++;
      }
    }
    for (const t of [...headToks, ...pathToks]) {
      if (queryTermSet.has(t)) entry.coveredTerms.add(t);
    }
    const totalCovered = entry.coveredTerms.size;
    if (headCovered >= 2) {
      entry.score *= 1 + Math.min(0.9, 0.24 * (headCovered - 1) + 0.1 * headRareCovered);
    } else if (totalCovered >= 2) {
      entry.score *= 1 + Math.min(0.55, 0.18 * (totalCovered - 1));
    }
    // Demote header/preamble comment pieces when comparing against real code definitions.
    if (entry.piece.role === ROLE_IMPL && entry.piece.sym === '' && entry.piece.start === 1) {
      entry.score *= 0.65;
    }
  };

  // A file can supply coverage, graph edges and snippets in one query. Read the same revision for all three.
  const lineCache = new Map<string, string[] | null>();
  const fileLines = (file: string) => {
    if (!lineCache.has(file)) {
      try {
        lineCache.set(file, fs.readFileSync(path.join(handle.root, file), 'utf8').split(/\r?\n/));
      } catch {
        lineCache.set(file, null);
      }
    }
    return lineCache.get(file);
  };
  const selectFilePieces = (windows: Candidate[], checkBody: boolean) => {
    const needBody =
      checkBody &&
      (signals.exactStrings.length > 0 || windows.some((c) => c.piece.def !== windows[0].piece.def));
    const lines = needBody ? fileLines(windows[0].piece.file) : null;
    if (lines && signals.exactStrings.length > 0) {
      for (const cand of windows) {
        const p = cand.piece;
        const bodyLower = lines.slice(p.start - 1, p.end).join('\n').toLowerCase();
        const fileLow = p.file.toLowerCase();
        const headLow = p.head.toLowerCase();
        let phraseHits = 0;
        let bodyExactHits = 0;
        for (const ex of signals.exactStrings) {
          if (ex.length < 4 || !bodyLower.includes(ex)) continue;
          if (ex.includes(' ') && ex.length >= 8) phraseHits++;
          else if (!fileLow.includes(ex) && !headLow.includes(ex)) bodyExactHits++;
        }
        if (bodyExactHits > 0) cand.score *= 1 + 0.22 * Math.min(2, bodyExactHits);
        if (phraseHits > 0) cand.score = (cand.score + 6.0 * Math.min(2, phraseHits)) * (1 + 0.75 * Math.min(2, phraseHits));
      }
    }
    const defs = new Map<number, Candidate>();
    const boosted = new Set<number>();
    for (const cand of windows.sort((a, b) => b.score - a.score)) {
      const p = cand.piece;
      if (lines) {
        const body = lines.slice(p.start - 1, p.end).join('\n');
        for (const t of codeTerms(body, Infinity)) if (queryTermSet.has(t)) cand.coveredTerms.add(t);
      }
      const best = defs.get(p.def);
      if (!best) defs.set(p.def, cand);
      else {
        // Keep the winning span, not a synthetic span stretching across the entire definition.
        if (!boosted.has(p.def)) best.score += 0.08 * cand.score;
        boosted.add(p.def);
        for (const t of cand.coveredTerms) best.coveredTerms.add(t);
      }
    }
    const [first, ...rest] = [...defs.values()].sort((a, b) => b.score - a.score);
    let second: Candidate | undefined;
    let bestMarginal = 0;
    let lexical = first.score;
    for (const cand of rest) {
      let gain = 0;
      for (const t of cand.coveredTerms) {
        if (!first.coveredTerms.has(t)) gain += (termDf.get(t) ?? 0) <= rareCap ? 1.5 : 1;
      }
      if (!gain && first.piece.sym && cand.piece.sym === first.piece.sym && Math.abs(cand.piece.def - first.piece.def) <= 25) continue;
      const marginal = cand.score * (1 + Math.min(0.95, 0.38 * gain));
      if (marginal > bestMarginal) {
        bestMarginal = marginal;
        second = cand;
        lexical = first.score + cand.score * (gain ? 0.2 : 0.08);
      }
    }
    return { pieces: second ? [first, second] : [first], lexical };
  };

  interface FileAgg {
    file: string;
    role: FileRole;
    lexical: number;
    /** Track incoming graph signals individually so hub files cannot explode via unbounded linear sum. */
    graphEdges: number[];
    pieces: Candidate[];
  }
  const byFile = new Map<string, FileAgg>();
  for (const entry of pieceMap.values()) {
    scorePiece(entry);
    let agg = byFile.get(entry.piece.file);
    if (!agg) {
      agg = { file: entry.piece.file, role: entry.piece.role, lexical: 0, graphEdges: [], pieces: [] };
      byFile.set(entry.piece.file, agg);
    }
    agg.pieces.push(entry);
    agg.lexical = Math.max(agg.lexical, entry.score);
  }
  // Limit body I/O to the leading files; all others still diversify on definition and path coverage.
  const preliminary = [...byFile.values()].sort((a, b) => b.lexical - a.lexical);
  const prePhraseMax = preliminary[0]?.lexical ?? 0;
  for (const [i, agg] of preliminary.entries()) {
    Object.assign(agg, selectFilePieces(agg.pieces, i < 30));
  }

  const directDefs = handle.findRareSymbolDefiners(symCandidates, 4);
  const allLex = [...byFile.values()].map((a) => a.lexical).sort((a, b) => b - a);
  const refScore = prePhraseMax > 0 ? prePhraseMax : (allLex[0] ?? 10);

  const ensureFileAgg = (f: string, role: FileRole): FileAgg | null => {
    if (!passesFilter(f)) return null;
    let agg = byFile.get(f);
    if (!agg) {
      agg = { file: f, role, lexical: 0, graphEdges: [], pieces: [] };
      byFile.set(f, agg);
    }
    return agg;
  };

  for (const files of directDefs.values()) {
    const mult = files.length <= 2 ? 0.56 : 0.35;
    const share = (refScore * mult) / Math.sqrt(files.length);
    for (const f of files) {
      const agg = ensureFileAgg(f, ROLE_IMPL);
      if (agg) agg.graphEdges.push(share);
    }
  }

  // Exact file-stem boost: when a query directly names a module stem (e.g. "tty" -> tty.go, "FS" -> fs.go,
  // "router" -> router.go) and few IMPL files own that stem, give it clean direct relevance.
  const stemCandidates = [
    ...new Set([
      ...signals.acronyms,
      ...signals.compounds,
      ...broadTerms.filter((t) => t.length >= 3 && (termDf.get(t) ?? 0) <= commonCap),
    ]),
  ].slice(0, 20);
  const directStems = handle.findImplByStem(stemCandidates);
  for (const [stem, files] of directStems) {
    if (files.length === 0 || files.length > 4) continue;
    const isShortAcronym = stem.length === 2 && acronymSet.has(stem);
    if (stem.length === 2 && !isShortAcronym) continue;
    const df = termDf.get(stem) ?? 0;
    const rarity = df > 0 && df <= rareCap ? 1.25 : 1.0;
    const mult = (stem.length >= 3 ? 0.32 : 0.34) * rarity;
    const share = (refScore * mult) / Math.sqrt(files.length);
    for (const f of files) {
      const existing = byFile.get(f);
      // Short 2-char stems (e.g. FS, DB, IO) only boost files whose head/path or body actually corroborates
      // the query beyond the 2-char path token itself, avoiding spurious locale/country-code file boosts.
      if (stem.length === 2) {
        if (!existing || existing.lexical <= 0) continue;
        const topPiece = existing.pieces[0]?.piece;
        const headToks = topPiece ? codeTerms(topPiece.head, 40) : [];
        const hasCorroboration = headToks.some((t) => t !== stem && queryTermSet.has(t));
        if (!hasCorroboration) continue;
      }
      const agg = ensureFileAgg(f, ROLE_IMPL);
      if (agg) agg.graphEdges.push(share);
    }
  }

  const topSeedAggs = [...byFile.values()]
    .sort((a, b) => b.lexical - a.lexical)
    .slice(0, 40);
  const seedMeta = handle.getFileMetaBatch(topSeedAggs.map((a) => a.file));

  const relatedMap = new Map<string, Map<string, number>>();
  const recordRelation = (from: string, to: string, weight: number) => {
    if (from === to) return;
    let m = relatedMap.get(from);
    if (!m) {
      m = new Map();
      relatedMap.set(from, m);
    }
    m.set(to, (m.get(to) ?? 0) + weight);
  };

  const bridgeStems: string[] = [];
  const allImportTargets: string[] = [];
  for (const agg of topSeedAggs) {
    const meta = seedMeta.get(agg.file);
    if (!meta) continue;
    if (meta.role === ROLE_TEST || meta.role === ROLE_DOC) {
      if (meta.stem.length >= 2) bridgeStems.push(meta.stem);
    }
    if (meta.imports) {
      for (const imp of meta.imports.split(' ')) {
        if (imp) allImportTargets.push(imp);
      }
    }
  }
  const stemImpls = handle.findImplByStem(bridgeStems);
  const importImpls = handle.findImplByImportTargets(allImportTargets);

  for (const agg of topSeedAggs) {
    const meta = seedMeta.get(agg.file);
    if (!meta || agg.lexical <= 0) continue;

    if (meta.role === ROLE_TEST) {
      const sameStem = stemImpls.get(meta.stem) ?? [];
      for (const target of sameStem) {
        if (target === agg.file) continue;
        const sameDir = path.posix.dirname(target) === meta.dir;
        if (meta.stem.length === 2 && !sameDir) continue;
        const boost = (agg.lexical * (sameDir ? 0.85 : 0.42)) / Math.sqrt(sameStem.length);
        const targetAgg = ensureFileAgg(target, ROLE_IMPL);
        if (targetAgg) {
          targetAgg.graphEdges.push(boost);
          recordRelation(target, agg.file, boost);
        }
      }
    }

    if (meta.role === ROLE_DOC) {
      const sameStem = stemImpls.get(meta.stem) ?? [];
      for (const target of sameStem) {
        if (target === agg.file) continue;
        if (meta.stem.length === 2 && path.posix.dirname(target) !== meta.dir) continue;
        const boost = (agg.lexical * 0.58) / Math.sqrt(sameStem.length);
        const targetAgg = ensureFileAgg(target, ROLE_IMPL);
        if (targetAgg) targetAgg.graphEdges.push(boost);
      }
    }

    if (meta.imports && (meta.role === ROLE_IMPL || meta.role === ROLE_TEST)) {
      const imps = meta.imports.split(' ').filter(Boolean);
      const targets = new Set<string>();
      for (const imp of imps) {
        for (const t of importImpls.get(imp) ?? []) {
          if (t !== agg.file) targets.add(t);
        }
      }
      if (targets.size > 0) {
        const isBarrel = meta.role === ROLE_IMPL && (meta.stem === 'index' || meta.stem === '__init__' || meta.stem === 'mod' || meta.stem === 'lib');
        const mult = meta.role === ROLE_TEST ? 0.45 : isBarrel ? 0.52 : 0.16;
        const share = (agg.lexical * mult) / Math.sqrt(targets.size);
        for (const t of targets) {
          const targetAgg = ensureFileAgg(t, ROLE_IMPL);
          if (targetAgg) {
            targetAgg.graphEdges.push(share);
            recordRelation(agg.file, t, share);
            recordRelation(t, agg.file, share * 0.7);
          }
        }
      }
    }
  }

  // Rare-symbol reference hop on top 8 IMPL/TEST seeds (bridges same-package Go files & cross-module callers).
  // Filter out ubiquitous framework-core symbols referenced across >= half of the seeds (e.g. Program, Command,
  // Echo, RequestCtx) and dampen hub files with large piece counts so central monoliths cannot drown feature files.
  const symbolSeeds = topSeedAggs.filter((a) => a.role === ROLE_IMPL || a.role === ROLE_TEST).slice(0, 8);
  const seedIdents: { seed: FileAgg; focus: Set<string>; header: Set<string> }[] = [];
  const identSeedFreq = new Map<string, number>();
  for (const seed of symbolSeeds) {
    if (o.signal.aborted) break;
    const lines = fileLines(seed.file);
    if (!lines || !seed.pieces.length) continue;
    const spans = seed.pieces.map(({ piece: p }) => lines.slice(Math.max(0, p.start - 1), Math.min(lines.length, p.end)).join('\n'));
    const focus = extractBodyIdents(spans.join('\n'), 120);
    const header = extractBodyIdents(lines.slice(0, 70).join('\n'), 50, focus);
    seedIdents.push({ seed, focus, header });
    for (const id of [...focus, ...header]) identSeedFreq.set(id, (identSeedFreq.get(id) ?? 0) + 1);
  }
  const maxSeedRef = Math.max(2, Math.floor(seedIdents.length * 0.5));
  const candidateTargets = new Set<string>();
  const seedVotes: { seed: FileAgg; targetVotes: Map<string, number> }[] = [];
  for (const { seed, focus, header } of seedIdents) {
    const definersOf = (ids: Set<string>) => handle.findRareSymbolDefiners([...ids].filter((id) => (identSeedFreq.get(id) ?? 0) <= maxSeedRef), 5);
    const seedDir = path.posix.dirname(seed.file);
    const targetVotes = new Map<string, number>();
    for (const [id, files] of [...definersOf(focus), ...definersOf(header)]) {
      for (const target of files) {
        if (target === seed.file) continue;
        const sameDir = path.posix.dirname(target) === seedDir;
        const vote = focus.has(id) ? (sameDir ? 3.2 : 1.5) : (sameDir ? 1 : 0.5);
        targetVotes.set(target, (targetVotes.get(target) ?? 0) + vote);
        candidateTargets.add(target);
      }
    }
    if (targetVotes.size > 0) seedVotes.push({ seed, targetVotes });
  }
  const hubDamp = (pCount: number) => 1 / (1 + Math.log1p(Math.max(0, pCount - 12) / 15));
  const targetPieceCounts = handle.getFilePieceCounts([...candidateTargets]);
  for (const { seed, targetVotes } of seedVotes) {
    const norm = Math.sqrt(targetVotes.size);
    for (const [target, votes] of targetVotes) {
      const pCount = targetPieceCounts.get(target) ?? 1;
      const weight = seed.lexical * Math.min(0.42, (0.13 * Math.log1p(votes)) / norm) * hubDamp(pCount);
      const targetAgg = ensureFileAgg(target, ROLE_IMPL);
      if (targetAgg) {
        targetAgg.graphEdges.push(weight);
        recordRelation(seed.file, target, weight);
        recordRelation(target, seed.file, weight * 0.7);
      }
    }
  }

  // Follow definitions back to callers even when the caller shares no query terms with the seed.
  const callerSeeds = topSeedAggs.filter((a) => a.role === ROLE_IMPL && a.lexical > 0).slice(0, 4);
  const symbolOwners = new Map<string, Set<FileAgg>>();
  for (const seed of callerSeeds) {
    for (const { piece: { sym, head } } of seed.pieces.slice(0, 2)) {
      const cands = [sym];
      const recv = head.match(/^\s*func\s*\([^)]*?\b([A-Za-z_][A-Za-z0-9_]{5,})\s*\)/);
      if (recv) cands.push(recv[1].toLowerCase());
      for (const raw of cands) {
        if (raw.length < 6) continue;
        const tok = codeTerms(raw, 1)[0] ?? raw;
        const owners = symbolOwners.get(tok);
        if (owners) owners.add(seed);
        else symbolOwners.set(tok, new Set([seed]));
      }
    }
  }
  const symbolDf = handle.getTermPieceCounts([...symbolOwners.keys()]);
  const callerGroups: { seed: FileAgg; callerFiles: string[] }[] = [];
  const callerTargets = new Set<string>();
  let searched = 0;
  for (const [tok, owners] of symbolOwners) {
    if (o.signal.aborted || searched === 6) break;
    const df = symbolDf.get(tok) ?? 0;
    if (df < 2 || df > Math.min(18, rareCap)) continue;
    searched++;
    // Fetch the full posting list before checking fan-out: repeated windows need only one file vote.
    const implFiles = new Set(handle.searchFts([tok], 20, under).filter((p) => p.role === ROLE_IMPL).map((p) => p.file));
    for (const seed of owners) {
      const callerFiles = [...implFiles].filter((file) => file !== seed.file);
      if (!callerFiles.length || callerFiles.length > 8) continue;
      callerGroups.push({ seed, callerFiles });
      for (const file of callerFiles) callerTargets.add(file);
    }
  }
  const callerCounts = handle.getFilePieceCounts([...callerTargets]);
  for (const { seed, callerFiles } of callerGroups) {
    const seedDir = path.posix.dirname(seed.file);
    const norm = Math.sqrt(callerFiles.length);
    for (const callerFile of callerFiles) {
      const target = ensureFileAgg(callerFile, ROLE_IMPL);
      if (!target) continue;
      const sameDir = path.posix.dirname(callerFile) === seedDir;
      const weight = (seed.lexical * (sameDir ? 0.24 : 0.16) * hubDamp(callerCounts.get(callerFile) ?? 1)) / norm;
      target.graphEdges.push(weight);
      recordRelation(seed.file, callerFile, weight * 1.15);
      recordRelation(callerFile, seed.file, weight * 0.8);
    }
  }

  // Past-only (`<= HEAD`) Git Co-Change graph + Commit Message Symptom Bridge
  if (!o.signal.aborted && (await handle.ensureGitHistory(o.signal))) {
    const coSeeds = topSeedAggs.slice(0, 15);
    const coMap = handle.getCoChangeNeighbors(coSeeds.map((a) => a.file));
    for (const seed of coSeeds) {
      const neighbors = coMap.get(seed.file);
      if (!neighbors || seed.lexical <= 0) continue;
      for (const nb of neighbors) {
        const boost = seed.lexical * Math.min(0.75, 0.25 * Math.log1p(nb.weight * 2));
        const targetAgg = ensureFileAgg(nb.file, ROLE_IMPL);
        if (targetAgg) {
          targetAgg.graphEdges.push(boost);
          recordRelation(seed.file, nb.file, boost);
          recordRelation(nb.file, seed.file, boost);
        }
      }
    }

    const commitHits = handle.searchCommitMessages([...signals.highTerms, ...signals.allTerms].slice(0, 16), 25);
    if (commitHits.size > 0) {
      const maxCommit = Math.max(...commitHits.values());
      const cap = refScore * 0.45;
      const commitMeta = handle.getFileMetaBatch([...commitHits.keys()]);
      for (const [f, s] of commitHits) {
        const m = commitMeta.get(f);
        if (!m || m.role !== ROLE_IMPL) continue;
        const agg = ensureFileAgg(f, ROLE_IMPL);
        if (agg) agg.graphEdges.push((s / maxCommit) * cap);
      }
    }
  }

  const boostSet = new Set((o.boostFiles ?? []).map((f) => f.replace(/\\/g, '/')));
  const boostNeighbors = new Set<string>();
  if (boostSet.size > 0) {
    for (const f of boostSet) {
      for (const nb of relatedMap.get(f)?.keys() ?? []) boostNeighbors.add(nb);
    }
  }

  const rankedFiles: { agg: FileAgg; finalScore: number }[] = [];
  for (const agg of byFile.values()) {
    const rw = roleWeight(agg.role, signals.roleIntent);
    // Anti-hub dampening: strongest incoming bridge counts fully, additional incoming edges diminish rapidly
    let graphScore = 0;
    if (agg.graphEdges.length > 0) {
      agg.graphEdges.sort((a, b) => b - a);
      graphScore = agg.graphEdges[0];
      for (let i = 1; i < Math.min(agg.graphEdges.length, 6); i++) {
        graphScore += agg.graphEdges[i] * (0.2 / i);
      }
    }
    let score = agg.lexical * rw + graphScore * (agg.role === ROLE_IMPL ? 1.0 : rw);
    if (boostSet.has(agg.file)) score *= 1.15;
    else if (boostNeighbors.has(agg.file)) score *= 1.08;
    if (score > 0) rankedFiles.push({ agg, finalScore: score });
  }
  rankedFiles.sort((a, b) => b.finalScore - a.finalScore);

  const limit = o.limit ?? 8;
  const maxPerFile = limit <= 12 ? 2 : 1;
  const hits: Hit[] = [];
  const topFileSet = new Set(rankedFiles.slice(0, Math.max(limit, 8)).map((r) => r.agg.file));

  for (const { agg, finalScore } of rankedFiles) {
    if (hits.length >= limit) break;
    let chosen = agg.pieces.slice(0, maxPerFile).map((x) => x.piece);
    const onlyHeader = chosen.length > 0 && chosen.every((p) => p.sym === '' && p.start === 1);
    if (chosen.length === 0 || (onlyHeader && agg.role === ROLE_IMPL)) {
      // Apply the limit after grouping, or several windows of the same definition can occupy every slot.
      const inFile = handle.searchFilePieces(agg.file, broadTerms, -1);
      if (inFile.length > 0) {
        const named = inFile.filter((p) => p.sym);
        const candidates = (named.length ? named : inFile).map((piece) => {
          const cand = { piece, score: piece.bm25, coveredTerms: new Set<string>() };
          scorePiece(cand);
          return cand;
        });
        chosen = selectFilePieces(candidates, true).pieces.slice(0, maxPerFile).map((c) => c.piece);
      } else if (chosen.length === 0) {
        const primary = handle.getPrimaryPiece(agg.file);
        if (primary) chosen = [primary];
      }
    }
    const relPeers = relatedMap.get(agg.file);
    const related = relPeers
      ? [...relPeers.entries()]
          .filter(([f]) => !topFileSet.has(f))
          .sort((a, b) => b[1] - a[1])
          .slice(0, 2)
          .map(([f]) => f)
      : [];

    for (let i = 0; i < chosen.length && hits.length < limit; i++) {
      const p = chosen[i];
      const source = fileLines(p.file);
      if (!source) continue;
      const lines = pickLines(source, p.start, p.end, p.def, queryTermSet, signals.exactStrings);
      hits.push({
        file: p.file,
        start: p.start,
        end: p.end,
        line: p.def,
        head: p.head,
        lines,
        score: finalScore * (i === 0 ? 1 : 0.92),
        ...(i === 0 && related.length > 0 ? { related } : {}),
      });
    }
  }

  return { hits, pieces: pieceCount, files: fileCount, ...(repoMap ? { repoMap } : {}) };
}

export function forgetCodeIndexes(): void {
  closeAllCodeIndexes();
  syncLocks.clear();
}

export function forgetIdleCodeIndexes(idleMs: number, now = Date.now()): number {
  return closeIdleCodeIndexes(idleMs, now);
}
