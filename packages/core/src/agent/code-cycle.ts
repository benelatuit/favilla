import { createHash } from 'node:crypto';
import { fileDigest } from '../tools/filestate';
import { displayPath, normalizeForCompare } from '../util/paths';
import { oneLine } from '../util/text';

export interface FailedCodeState {
  hash: string;
  step: number;
  command: string;
  diagnostic: string;
  files: string[];
  warnedCount: number;
}

const MAX_TRACKED_STATES = 32;

/**
 * Computes a deterministic short SHA-256 fingerprint over the current contents of all workspace files modified
 * in this session. Returns `null` when no files have been modified or when any modified file exceeds `fileDigest`'s
 * 4 MB ceiling (`undefined`), preventing false collisions on large binary artifacts.
 */
export function computeWorkspaceStateHash(
  cwd: string,
  modifiedAbsFiles: Iterable<string>,
): { hash: string; files: string[] } | null {
  const byNorm = new Map<string, string>();
  for (const abs of modifiedAbsFiles) {
    if (!abs) continue;
    const norm = normalizeForCompare(abs);
    if (!byNorm.has(norm)) byNorm.set(norm, abs);
  }
  if (!byNorm.size) return null;

  const sorted = [...byNorm.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const h = createHash('sha256');
  const files: string[] = [];
  for (const [norm, abs] of sorted) {
    const d = fileDigest(abs);
    if (d === undefined) return null;
    h.update(norm);
    h.update('\0');
    h.update(d === null ? 'ABSENT' : d);
    h.update('\n');
    files.push(displayPath(cwd, abs));
  }
  return { hash: h.digest('hex').slice(0, 12), files };
}

/**
 * Tracks `<workspace modified-files digest> -> <failing test/check outcome>` across steps so an `A -> B -> A`
 * revert/oscillation back into an exact already-falsified code state is surfaced immediately on edit, before
 * spending another model turn and test run rediscovering the same failure.
 */
export class CodeStateCycleDetector {
  private readonly failed = new Map<string, FailedCodeState>();

  recordFailedRun(
    cwd: string,
    modifiedAbsFiles: Iterable<string>,
    step: number,
    command: string,
    diagnostic: string,
  ): string | null {
    const state = computeWorkspaceStateHash(cwd, modifiedAbsFiles);
    if (!state) return null;
    const prev = this.failed.get(state.hash);
    const cleanCmd = oneLine(command || 'check', 100);
    const cleanDiag = oneLine(diagnostic || 'check failed', 140);
    this.failed.delete(state.hash);
    this.failed.set(state.hash, {
      hash: state.hash,
      step: prev?.step ?? step,
      command: cleanCmd,
      diagnostic: cleanDiag,
      files: state.files.slice(0, 4),
      warnedCount: prev?.warnedCount ?? 0,
    });
    if (this.failed.size > MAX_TRACKED_STATES) {
      const oldest = this.failed.keys().next().value;
      if (oldest) this.failed.delete(oldest);
    }
    return `Dead-end code state ${state.hash} (${state.files.slice(0, 3).join(', ')}): "${oneLine(cleanCmd, 60)}" failed (${oneLine(cleanDiag, 85)})`;
  }

  checkAfterEdit(cwd: string, modifiedAbsFiles: Iterable<string>): string | null {
    const state = computeWorkspaceStateHash(cwd, modifiedAbsFiles);
    if (!state) return null;
    const hit = this.failed.get(state.hash);
    if (!hit) return null;
    hit.warnedCount++;
    return `[cycle-detected] Exact workspace code state (${state.hash} on ${hit.files.join(', ')}) already failed "${hit.command}" at step ${hit.step} (${hit.diagnostic}). Avoid repeating an A -> B -> A loop; inspect the failing contract and take a different approach.`;
  }

  size(): number {
    return this.failed.size;
  }
}
