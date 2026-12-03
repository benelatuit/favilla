import { fitEffort, type ModelInfo, type ResolvedProvider } from '../catalog/catalog';
import { adapterFor } from '../providers';
import type { Message, TextPart } from '../types';
import { newId } from '../util/id';
import { oneLine } from '../util/text';

const MAX_LEDGER_ITEMS = 18;
const MAX_ITEM_CHARS = 150;
const MAX_LEDGER_CHARS = 1800;

const HARD_CONSTRAINT_RE =
  /(?:不要|别|禁止|严禁|不能|不准|不许|切勿|算了|跳过|排除|只允许|必须|务必|\b(?:do not|don't|must not|never|without|skip|exclude|do NOT|must|only use)\b)/i;

const HARD_VALUE_RE =
  /(?:\bhttps?:\/\/\S+|\b\d{1,3}(?:\.\d{1,3}){3}:\d{2,5}\b|\bport\s+\d{2,5}\b|\bv?\d+\.\d+\.\d+(?:-[\w.]+)?\b|(?:^|[\s`"'])[\w./-]+:[0-9]+\b)/i;

function normalizeFactKey(line: string): string {
  return line
    .toLowerCase()
    .replace(/^[-*•\d.)\s]+/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function mergeFactAnchors(existing: string[], incoming: string[]): string[] {
  const seen = new Set(existing.map(normalizeFactKey));
  const merged = [...existing];
  for (const raw of incoming) {
    const clean = oneLine(raw.replace(/^[-*•\d.)\s]+/, '').trim(), MAX_ITEM_CHARS);
    if (clean.length < 6) continue;
    const key = normalizeFactKey(clean);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    merged.push(clean);
  }
  return merged.length > MAX_LEDGER_ITEMS ? merged.slice(merged.length - MAX_LEDGER_ITEMS) : merged;
}

/**
 * Deterministic `< 0.5ms` extraction of explicit user constraints, vetoes, and concrete endpoint/version anchors
 * from a user turn. Stored out-of-band (0 live prompt tokens) and fed only to compaction's `summaryAsk()`.
 */
export function extractTurnHardAnchors(userText: string): string[] {
  if (!userText.trim()) return [];
  const clauses = userText
    .split(/\r?\n|(?<=[。！？!?；;])\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
  const found: string[] = [];
  for (const clause of clauses) {
    if (clause.length < 4 || clause.length > 400) continue;
    if (HARD_CONSTRAINT_RE.test(clause) || HARD_VALUE_RE.test(clause)) {
      found.push(`User: ${oneLine(clause, MAX_ITEM_CHARS - 6)}`);
      if (found.length >= 6) break;
    }
  }
  return found;
}

/**
 * Optional zero-cloud-quota fact extraction on an ALREADY-discovered idle local sidecar (`llamacpp` / `ollama`)
 * after a substantive interactive cloud turn finishes. Cancelled immediately via `signal` if a new turn starts.
 */
export async function extractSidecarTurnFacts(opts: {
  model: ModelInfo;
  provider: ResolvedProvider;
  sessionId: string;
  userText: string;
  assistantText: string;
  changedFiles: string[];
  signal: AbortSignal;
}): Promise<string[]> {
  const { model, provider, sessionId, userText, assistantText, changedFiles, signal } = opts;
  if (signal.aborted) return [];
  const turnDigest = [
    userText ? `User request:\n${userText.slice(0, 1200)}` : '',
    changedFiles.length ? `Changed files: ${changedFiles.slice(0, 8).join(', ')}` : '',
    assistantText ? `Assistant outcome:\n${assistantText.slice(-1600)}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
  if (turnDigest.length < 80) return [];

  const msg: Message = {
    id: newId('m'),
    role: 'user',
    parts: [
      {
        type: 'text',
        text: `${turnDigest}\n\nList up to 3 terse factual bullets (<= 110 chars each) capturing ONLY durable hard facts from this turn (explicit user vetoes/decisions, verified root cause, exact port/version/commit/config values). Output nothing ("NONE") if there are no durable hard facts.`,
      },
    ],
    time: Date.now(),
  };

  const linked = AbortSignal.any([signal, AbortSignal.timeout(8_000)]);
  const res = await adapterFor(provider.api).stream(
    {
      model,
      provider,
      system: 'Extract concise verbatim technical facts and user constraints. Never invent or generalize.',
      tools: [],
      messages: [msg],
      effort: fitEffort(model, 'off'),
      maxOutputTokens: Math.min(220, model.maxOutput),
      sessionId: `${sessionId}-sidecar-facts`,
      turnId: newId('x'),
      turnStart: 0,
      signal: linked,
    },
    () => {},
  );
  if (linked.aborted) return [];
  const text = res.parts
    .filter((p): p is TextPart => p.type === 'text')
    .map((p) => p.text)
    .join('')
    .trim();
  if (!text || /^none\.?$/i.test(text)) return [];
  return text
    .split(/\r?\n/)
    .map((l) => l.replace(/^[-*•\d.)\s]+/, '').trim())
    .filter((l) => l.length >= 8 && !/^none\.?$/i.test(l))
    .slice(0, 3);
}

export function formatCompactionFactLedger(facts: readonly string[]): string {
  if (!facts.length) return '';
  const lines: string[] = [];
  let total = 0;
  for (const f of facts) {
    const bullet = `- ${f}`;
    if (total + bullet.length + 1 > MAX_LEDGER_CHARS) break;
    lines.push(bullet);
    total += bullet.length + 1;
  }
  if (!lines.length) return '';
  return `Session fact ledger (captured out-of-band across earlier turns; preserve every still-valid constraint, veto, and exact identifier in <summary>):\n${lines.join('\n')}`;
}

/**
 * Multi-hop compaction anti-drift: deterministically rescues high-signal constraint/veto/value bullets from an
 * earlier `<summary>` whose key identifiers were omitted in the new `<summary>` (without carrying superseded items).
 */
export function extractCarriedSummaryAnchors(prevSummary: string, nextBody: string): string[] {
  if (!prevSummary.trim()) return [];
  const lowerNext = nextBody.toLowerCase();
  const carried: string[] = [];
  const seenKeys = new Set<string>();
  let totalChars = 0;

  for (const rawLine of prevSummary.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (/^carried (?:image notes|anchors)/i.test(line)) break;
    if (!line || line.length < 12 || line.length > 260) continue;
    if (/^#+\s/.test(line)) continue;
    if (/^(?:[-*•]\s*)?`?\[[ x~]\]/i.test(line)) continue;
    if (/:\s*$|(?:\*\*|\*|_):\s*$/.test(line)) continue;
    if (/\b(?:active criteria|criteria status|in progress|working on it|remaining open|\d+\s*\/\s*\d+\s*met)\b/i.test(line)) continue;
    if (/\[(img-\d+)\]/i.test(line)) continue;
    if (!HARD_CONSTRAINT_RE.test(line) && !HARD_VALUE_RE.test(line)) continue;

    // Extract salient anchor tokens (URLs, host:port, semver, path:line, file names, quoted identifiers).
    const tokens = new Set<string>();
    for (const m of line.matchAll(/https?:\/\/[^\s)`"']+|(?:\d{1,3}\.){3}\d{1,3}:\d{2,5}|\bport\s+\d{2,5}\b|\bv?\d+\.\d+\.\d+(?:-[\w.]+)?\b|[\w./-]+\.[A-Za-z0-9]{1,6}(?::\d+)?|`([^`\n]{2,60})`/gi)) {
      const tok = (m[1] ?? m[0]).trim().toLowerCase();
      if (tok.length >= 3 && !tok.endsWith('…')) tokens.add(tok);
    }
    const clean = oneLine(line.replace(/^[-*•\d.)\s]+/, '').trim(), MAX_ITEM_CHARS);
    const key = normalizeFactKey(clean);
    if (!key || seenKeys.has(key)) continue;

    let alreadyPresent = lowerNext.includes(key.slice(0, Math.min(key.length, 36)));
    if (!alreadyPresent && tokens.size > 0) {
      const hits = [...tokens].filter((t) => lowerNext.includes(t)).length;
      alreadyPresent = tokens.size >= 3 ? hits >= Math.ceil(tokens.size * 0.75) : hits === tokens.size;
    }
    if (alreadyPresent) continue;

    const bullet = `- ${clean}`;
    if (totalChars + bullet.length + 1 > 680) break;
    seenKeys.add(key);
    carried.push(bullet);
    totalChars += bullet.length + 1;
    if (carried.length >= 6) break;
  }
  return carried;
}
