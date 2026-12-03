import fs from 'node:fs';
import path from 'node:path';
import type { Goal, Message, SessionMeta, TextPart, ToolCallPart, ToolEvidence, ToolResultPart } from '../types';
import type { ToolBinding } from '../tools/types';
import type { LanguageServers } from '../tools/lsp';
import { GOAL_ASK_AFTER, GOAL_EVERY, HAND_MADE } from './turn-policy';
import { relayPacingNote } from './relay-pacing';
import { recordedEvidence, recoveryNote } from './evidence';
import {
  CODE_FILE,
  DOCUMENT_FILE,
  PROSE_DOC_FILE,
  STANDALONE_DOC_PATH,
  changesProject,
  checkDocumentProse,
  docStyleNote,
} from './turn-checks';
import { INTERFACE_FILE, promptAsset, scratchDir } from '../prompt/system';
import { openCriteria } from '../tools/goal';
import { newId } from '../util/id';
import { stableStringify } from '../util/json';
import { displayPath, normalizeForCompare, readSelector, resolvePath, toForward } from '../util/paths';
import { oneLine } from '../util/text';

export interface DocSourceCache {
  path: string;
  end: number;
  firstWrite: number;
  touches: Set<string>;
  includedAfterWrite: Set<string>;
  selectors: Map<string, string>;
  text: string;
  hasChunks: boolean;
}

export interface SessionPostcheckHost {
  readonly meta: SessionMeta;
  readonly role: string;
  readonly turn: string;
  readonly system: string;
  readonly messages: readonly Message[];
  readonly bindings: readonly ToolBinding[];
  readonly notes: string[];
  readonly callHistory: string[];
  readonly editFailures: Map<string, number>;
  readonly docStyleChecks: Map<string, number>;
  readonly lspFlaggedFiles: Set<string>;
  readonly changedInReply: string[];
  readonly runningTools: ReadonlyMap<string, { started: number }>;
  readonly unlockedMedia: Set<string>;
  readonly loadedTools: Set<string>;
  readonly brief?: { text: string };
  readonly budget: { window: number; toolOutputChars: number };
  painted: boolean;
  codeFilmNoted: boolean;
  relayPacingNoted: boolean;
  engineeringNoted: boolean;
  writingDocsNoted: boolean;
  consecutiveErrorSteps: number;
  roundsSinceUser: number;
  goalAsked: boolean;
  docSources?: DocSourceCache;
  languageServers(): LanguageServers | null;
  binding(name: string): ToolBinding | undefined;
  mediaHidden(name: string): boolean;
  appendVisibleSpecs(): void;
  changesFiles(call: ToolCallPart): boolean;
  defersTools(): boolean;
  loadTools(names: string[]): { text: string };
  noteInterfaces(): void;
  noteDocuments(): void;
  noteWritingDocs(): void;
  setGoal(goal: Goal | undefined): void;
  toolName(kind: ToolBinding['def']['kind']): string;
}

export function extractToolFiles(cwd: string, input: any): string[] {
  return typeof input?.path === 'string'
    ? [resolvePath(cwd, input.path)]
    : Array.isArray(input?.paths)
      ? input.paths.map((p: string) => resolvePath(cwd, readSelector(String(p), cwd).path))
      : typeof input?.patch === 'string'
        ? [...input.patch.matchAll(/^\*\*\* (?:Add|Update) File: (.+)$/gm)].map((m: RegExpMatchArray) => resolvePath(cwd, m[1].trim()))
        : [];
}

export async function collectPostEditTypeDiagnostics(
  host: SessionPostcheckHost,
  kind: string,
  input: any,
  content: string,
  preErrors?: Map<string, Set<string>>,
): Promise<string> {
  const earlier = host.changedInReply.splice(0);
  const servers = host.languageServers();
  if (!servers) return '';
  const files = [...new Set([...earlier, ...extractToolFiles(host.meta.cwd, input)])];
  const covered = files.filter((f) => servers.covers(f)).slice(0, 4);
  if (!covered.length) return '';
  if (kind === 'read') {
    for (const f of covered) servers.warm(f);
    return '';
  }
  if (!(kind === 'write' || kind === 'edit' || kind === 'patch' || kind === 'shell') || content.includes('Syntax errors in')) return '';
  const notes: string[] = [];
  for (const f of covered) {
    if (!fs.existsSync(f)) continue;
    if (!servers.isWarm(f)) {
      servers.warm(f);
      continue;
    }
    const r = await servers.errors(f, 300);
    if (!r) continue;
    const shown = displayPath(host.meta.cwd, f);
    const normKey = normalizeForCompare(f);
    if (!r.diagnostics.length) {
      if (host.lspFlaggedFiles.delete(normKey)) notes.push(`${r.server}: all errors resolved in ${shown}.`);
      continue;
    }
    const baseline = preErrors?.get(normKey);
    const fresh = baseline?.size
      ? r.diagnostics.filter((d) => !baseline.has(`${d.code ?? ''}:${d.message}`))
      : r.diagnostics;
    if (!fresh.length) continue;
    host.lspFlaggedFiles.add(normKey);
    const omitted = r.diagnostics.length - fresh.length;
    const omittedSuffix = omitted > 0 ? ` (${omitted} pre-existing unchanged omitted)` : '';
    notes.push(
      `${r.server} reports ${fresh.length} error${fresh.length === 1 ? '' : 's'} in ${shown} now${omittedSuffix}:\n${fresh
        .slice(0, 8)
        .map((d) => `  ${d.line}:${d.column} ${d.message}`)
        .join('\n')}${fresh.length > 8 ? `\n  … ${fresh.length - 8} more` : ''}`,
    );
  }
  return notes.length ? `\n\n${notes.join('\n')}` : '';
}

export function markSessionCriteriaMet(
  host: Pick<SessionPostcheckHost, 'meta' | 'setGoal'>,
  call: ToolCallPart,
  b: ToolBinding,
  out: { isError?: boolean; display?: ToolResultPart['display'] },
  seen: ToolEvidence,
): string {
  const raw = (call.input as Record<string, unknown> | undefined)?.meets;
  const asked = (Array.isArray(raw) ? raw : raw === undefined ? [] : [raw]).map(Number).filter((n) => Number.isInteger(n) && n > 0);
  if (!asked.length || !(b.spec.parameters as { properties?: Record<string, unknown> }).properties?.meets) return '';
  const goal = host.meta.goal;
  if (!goal?.criteria.length) return '\n(meets: no goal criteria are set, so nothing was marked.)';
  if (out.isError) return `\n(Goal criteria ${asked.join(', ')} stay open: this did not pass.)`;
  const d = out.display;
  if (seen.failure || (b.def.kind === 'shell' ? seen.run?.outcome !== 'passed' || (d?.kind === 'terminal' && d.background) : seen.run && seen.run.outcome !== 'passed')) {
    return `\n(Goal criteria ${asked.join(', ')} stay open: this did not pass.)`;
  }
  if (seen.run?.before) return `\n(Goal criteria ${asked.join(', ')} stay open: this ran on the code before the changes.)`;
  if (b.def.kind === 'check' && (d?.kind !== 'checks' || !d.results.length || d.incomplete || (d.probe && (!d.probe.results.length || d.probe.skipped || d.probe.results.some((r) => r.outcome !== 'detected'))))) {
    return `\n(Goal criteria ${asked.join(', ')} stay open: the requested checks or sensitivity sample did not establish them.)`;
  }
  const evidence =
    d?.kind === 'checks'
      ? `${d.before ? 'Before-code: ' : ''}${d.results.map((r) => r.command).join('; ')} passed${d.probe ? '; sampled reversions detected' : ''}`
      : d?.kind === 'terminal'
        ? `${d.command} exited 0`
        : call.name;
  const next = structuredClone(goal);
  const missing = asked.filter((n) => !next.criteria[n - 1]);
  for (const n of asked) {
    const c = next.criteria[n - 1];
    if (c) Object.assign(c, { done: true, evidence: oneLine(evidence, 200), proved: true });
  }
  next.updated = Date.now();
  host.setGoal(next);
  const open = openCriteria(next);
  const marked = asked.filter((n) => !missing.includes(n));
  return `\n(Goal: ${marked.length ? `marked ${marked.join(', ')} met` : 'nothing marked'}${missing.length ? `; there is no criterion ${missing.join(', ')}` : ''}. ${open.length ? `Still open: ${open.map((c) => c.n).join(', ')}.` : 'Every criterion is met.'})`;
}

export function buildDocSourceCorpus(host: SessionPostcheckHost, docAbsPath: string): string {
  const normDoc = normalizeForCompare(docAbsPath);
  const base = path.basename(docAbsPath).toLowerCase();
  let cache = host.docSources;
  if (!cache || cache.path !== normDoc || [...cache.selectors].some(([spec, old]) => readSelector(spec, host.meta.cwd).path !== old)) {
    cache = host.docSources = { path: normDoc, end: 0, firstWrite: Infinity, touches: new Set(), includedAfterWrite: new Set(), selectors: new Map(), text: '', hasChunks: false };
  }
  for (let i = cache.end; i < host.messages.length; i++) {
    const m = host.messages[i];
    if (m.role !== 'assistant') continue;
    for (const p of m.parts) {
      if (p.type !== 'tool_call') continue;
      const kind = host.binding(p.name)?.def.kind;
      const input = p.input as { paths?: unknown } | null;
      if (Array.isArray(input?.paths)) {
        for (const value of input.paths) {
          const spec = String(value);
          if (spec.includes(':')) cache.selectors.set(spec, readSelector(spec, host.meta.cwd).path);
        }
      }
      const byPath = extractToolFiles(host.meta.cwd, p.input).some((f) => normalizeForCompare(f) === normDoc);
      const cmd = typeof (p.input as { command?: unknown })?.command === 'string' ? String((p.input as { command?: string }).command) : '';
      const byShell = kind === 'shell' && cmd.toLowerCase().includes(base);
      if (byPath || byShell) {
        if (cache.includedAfterWrite.has(p.id)) {
          host.docSources = undefined;
          return buildDocSourceCorpus(host, docAbsPath);
        }
        cache.touches.add(p.id);
        if ((kind === 'write' || kind === 'edit' || kind === 'patch' || (byShell && changesProject(cmd) !== null)) && i < cache.firstWrite) {
          cache.firstWrite = i;
        }
      }
    }
  }
  const chunks: string[] = [];
  for (let i = cache.end; i < host.messages.length; i++) {
    const m = host.messages[i];
    for (const p of m.parts) {
      if (m.role === 'user' && m.origin === 'user' && p.type === 'text' && !p.synthetic) {
        chunks.push(p.text);
      } else if (p.type === 'tool_result' && !p.isError && (i < cache.firstWrite || !cache.touches.has(p.callId))) {
        if (i >= cache.firstWrite) cache.includedAfterWrite.add(p.callId);
        chunks.push(p.content);
        if (p.display?.kind === 'terminal') chunks.push(p.display.output);
      }
    }
  }
  cache.end = host.messages.length;
  if (chunks.length) {
    cache.text += (cache.hasChunks ? '\n' : '') + chunks.join('\n');
    cache.hasChunks = true;
  }
  return cache.text;
}

export function validateSessionWrittenDocument(host: SessionPostcheckHost, docAbsPath: string): void {
  const rel = toForward(path.relative(host.meta.cwd, docAbsPath));
  if (rel.startsWith('..') || /(?:^|\/)\./.test(rel) || /(?:^|\/)(?:__tests__|__snapshots__|fixtures?|testdata)(?:\/|$)/i.test(rel)) return;
  if (/^(?:AGENTS|CLAUDE)\.md$/i.test(path.basename(docAbsPath))) return;
  const key = normalizeForCompare(docAbsPath);
  const used = host.docStyleChecks.get(key) ?? 0;
  if (used >= 2) return;
  let docText = '';
  try {
    docText = fs.readFileSync(docAbsPath, 'utf8');
  } catch {
    return;
  }
  if (docText.length < 80) return;
  const sentences = checkDocumentProse(docText, buildDocSourceCorpus(host, docAbsPath), 8);
  if (!sentences.length) return;
  host.docStyleChecks.set(key, used + 1);
  host.notes.push(docStyleNote(displayPath(host.meta.cwd, docAbsPath), sentences));
}

export function trackSessionToolOutcome(
  host: SessionPostcheckHost,
  call: ToolCallPart,
  b: ToolBinding,
  input: any,
  result: ToolResultPart,
  progress = false,
): void {
  const isError = !!result.isError;
  host.callHistory.push(progress && !isError ? `${call.name}:${newId('p')}:ok` : `${call.name}:${stableStringify(call.input)}:${isError ? 'err' : 'ok'}`);
  if (host.callHistory.length > 30) host.callHistory.shift();
  if (b.def.kind === 'draw' && call.name === 'paint') host.painted = true;
  if (host.mediaHidden(b.spec.name)) {
    host.unlockedMedia.add(b.spec.name);
    host.appendVisibleSpecs();
  }
  const command = typeof input.command === 'string' ? input.command : Array.isArray(input.command) ? input.command.join(' ') : '';
  const chosenLook = /^KIND:.*$/m.exec(host.brief?.text ?? '')?.[0] ?? '';
  if (!isError && b.def.kind === 'shell' && host.brief && !host.painted && !host.codeFilmNoted && HAND_MADE.test(chosenLook) && /\bffmpeg\b/.test(command) && /\.(mp4|webm|mov|mkv)\b/i.test(command)) {
    host.codeFilmNoted = true;
    host.notes.push('Brief specifies a hand-made look, but paint was not used. Paint key plates with paint (transparent ground) and re-render.');
  }
  if ((b.def.kind === 'edit' || b.def.kind === 'patch') && typeof input.path === 'string') {
    const key = input.path;
    host.editFailures.set(key, isError ? (host.editFailures.get(key) ?? 0) + 1 : 0);
  }
  if (!host.relayPacingNoted && host.changesFiles(call)) {
    const pacing = relayPacingNote(host.meta.provider).trim();
    if (pacing) {
      host.notes.push(pacing);
      host.relayPacingNoted = true;
    }
  }
  const scratch = normalizeForCompare(scratchDir(host.meta.cwd));
  const diffFiles = !isError && result.display?.kind === 'diff' && call.name !== 'checkpoint' ? result.display.files.map((f) => resolvePath(host.meta.cwd, f.path)) : [];
  const termWritten = !isError && result.display?.kind === 'terminal' && result.display.written?.length ? result.display.written.map((p) => resolvePath(host.meta.cwd, p)) : [];
  const shellDocs: string[] = [];
  const shellUi: string[] = [];
  if (!isError && b.def.kind === 'shell' && command && changesProject(command) !== null) {
    const beganAt = host.runningTools.get(call.id)?.started ?? (Date.now() - (result.durationMs ?? 0));
    const baseDir = typeof input.workdir === 'string' ? resolvePath(host.meta.cwd, input.workdir) : host.meta.cwd;
    for (const m of command.matchAll(/[\w./-]+\.(?:md|mdx|rst|adoc)\b/gi)) {
      const cand = resolvePath(baseDir, m[0]);
      try {
        if (fs.statSync(cand).mtimeMs >= beganAt - 100) shellDocs.push(cand);
      } catch {}
    }
    for (const m of command.matchAll(/[\w./-]+\.(?:tsx|jsx|vue|svelte|astro|css|scss|sass|less|html?)\b/gi)) {
      const cand = resolvePath(baseDir, m[0]);
      try {
        if (fs.statSync(cand).mtimeMs >= beganAt - 100) shellUi.push(cand);
      } catch {}
    }
  }
  const written = [...new Set([...(result.evidence?.writes ?? []), ...diffFiles, ...termWritten, ...shellDocs, ...shellUi])].filter(
    (f) => !normalizeForCompare(resolvePath(host.meta.cwd, f)).startsWith(scratch),
  );
  const readPaths = (result.evidence?.reads ?? []).map((r) => r.path).filter((f) => !normalizeForCompare(resolvePath(host.meta.cwd, f)).startsWith(scratch));
  if (!isError && host.role === 'main' && written.some((f) => CODE_FILE.test(f)) && !host.engineeringNoted && !host.system.includes('# Engineering standards')) {
    host.engineeringNoted = true;
    host.notes.push(promptAsset('engineering'));
  }
  if (!isError && host.role !== 'explore' && [...written, ...readPaths].some((f) => INTERFACE_FILE.test(f))) {
    if (host.defersTools() && !host.loadedTools.has('browser') && host.binding('browser')) {
      host.notes.push(`Loaded browser (already active, do not call load_tools):\n\n${host.loadTools(['browser']).text}`);
    }
    host.noteInterfaces();
  }
  if (!isError && host.role === 'main') {
    if (written.some((f) => DOCUMENT_FILE.test(f)) || readPaths.some((f) => DOCUMENT_FILE.test(f) && !/\.[ct]sv$/i.test(f))) {
      host.noteDocuments();
    } else if (readPaths.some((f) => /\.[ct]sv$/i.test(f))) {
      const isProjectCode = (f: string) => CODE_FILE.test(f) && !normalizeForCompare(resolvePath(host.meta.cwd, f)).startsWith(scratch);
      const hadCode =
        [...written, ...readPaths].some(isProjectCode) ||
        recordedEvidence(host.messages.filter((m) => m.turn === host.turn)).some(
          ({ evidence }) =>
            evidence.writes?.some(isProjectCode) ||
            evidence.reads?.some((r) => isProjectCode(r.path)) ||
            evidence.writtenFiles?.some((w) => isProjectCode(w.path)),
        );
      if (!hadCode) host.noteDocuments();
    }
  }
  if (!isError && host.role === 'main' && written.some((f) => STANDALONE_DOC_PATH.test(toForward(path.relative(host.meta.cwd, resolvePath(host.meta.cwd, f)))))) {
    host.noteWritingDocs();
  }
  if (!isError && host.role === 'main' && host.writingDocsNoted && process.env.FAVILLA_DOC_STYLE_CHECK !== '0' && !result.content.includes('The connection dropped while you were writing this file:')) {
    for (const f of written) {
      if (PROSE_DOC_FILE.test(f)) validateSessionWrittenDocument(host, resolvePath(host.meta.cwd, f));
    }
  }
}

export function countRepeatedToolCalls(callHistory: readonly string[]): number {
  const last = callHistory[callHistory.length - 1];
  if (!last) return 0;
  return callHistory.slice(-8).filter((x) => x === last).length;
}

export function buildStepReminders(host: SessionPostcheckHost, results: ToolResultPart[], calls: ToolCallPart[] = []): TextPart[] {
  const out: string[] = [];
  const beforeNotes = out.length;
  if (results.some((r) => r.evidence?.failure)) {
    const previous = recordedEvidence(host.messages.filter((m) => m.turn === host.turn)).map((r) => r.evidence);
    for (const r of results) {
      if (!r.evidence) continue;
      const note = recoveryNote(previous, r.evidence);
      if (note) out.push(note);
      previous.push(r.evidence);
    }
  } else if (countRepeatedToolCalls(host.callHistory) >= 3) {
    out.push('You have made the same call with the same outcome several times. Stop and reconsider: re-read the error, check your assumptions, and try a different approach.');
  }
  for (const [file, n] of host.editFailures) {
    if (n >= 2) {
      out.push(`Edits to ${file} failed ${n} times in a row. Read the file again and base the next edit on its exact current content.`);
      host.editFailures.set(file, 0);
    }
  }
  const inspectedSource = calls.some((c) => {
    const kind = host.bindings.find((b) => b.spec.name === c.name)?.def.kind;
    return kind === 'read' || kind === 'grep' || kind === 'glob' || c.name === 'symbols' || c.name === 'recall';
  });
  if (results.some((r) => r.isError) && !inspectedSource) {
    host.consecutiveErrorSteps++;
    if (host.consecutiveErrorSteps >= 3 && out.length === beforeNotes) {
      out.push('Three consecutive steps failed without inspecting source files. Pause trial-and-error changes: read the exact failing caller, test, or type definition to verify the root cause before editing again.');
      host.consecutiveErrorSteps = 0;
    }
  } else {
    host.consecutiveErrorSteps = 0;
  }
  host.roundsSinceUser++;
  const goal = host.meta.goal;
  if (host.role === 'main' && goal && host.roundsSinceUser % GOAL_EVERY === 0) {
    const open = openCriteria(goal);
    out.push(`Criteria (${host.roundsSinceUser} steps): ${goal.objective} | ${open.length ? `Open: ${open.map((c) => `${c.n}. ${c.text}`).join('; ')}` : 'All met; finish up.'}`);
  }
  if (host.role === 'main' && !goal && !host.goalAsked && host.roundsSinceUser >= GOAL_ASK_AFTER && host.bindings.some((b) => b.def.kind === 'goal')) {
    host.goalAsked = true;
    out.push(`Task passed ${host.roundsSinceUser} steps; call ${host.toolName('goal')} if significant work remains.`);
  }
  if (results.some((r) => r.content.length > host.budget.toolOutputChars * 0.9) && host.budget.window <= 65_536) {
    out.push('That output was large for your context window. Narrow later reads and searches.');
  }
  return out.map((text) => ({ type: 'text', text: `<harness-note>${text}</harness-note>`, synthetic: true }));
}
