interface Pacing { ceilingSec: number; chunkLines: number }
const advice = new Map<string, Pacing>();

export function recordProviderStreamCut(provider: string, elapsedMs: number, streamedChars: number): Pacing | null {
  if (!Number.isFinite(elapsedMs) || !(streamedChars > 0)) return null;
  if (elapsedMs < 28_000 || (elapsedMs < 55_000 && streamedChars < 1_200)) return null;
  const ceilingSec = Math.min(advice.get(provider)?.ceilingSec ?? Infinity, Math.max(45, Math.round(elapsedMs / 1000)));
  const pacing = { ceilingSec, chunkLines: ceilingSec <= 75 ? 120 : ceilingSec <= 105 ? 150 : 200 };
  advice.set(provider, pacing);
  return pacing;
}

export function getProviderPacingAdvice(provider: string): Pacing | null {
  return advice.get(provider) ?? null;
}

export function resetProviderPacing(provider?: string): void {
  if (provider === undefined) advice.clear();
  else advice.delete(provider);
}

export function relayPacingNote(provider: string): string {
  const pacing = getProviderPacingAdvice(provider);
  return pacing ? ` This relay cuts streams around ~${pacing.ceilingSec}s — split large file writes/edits/patches into <= ${pacing.chunkLines}-line chunks so each reply finishes well under the limit.` : '';
}
