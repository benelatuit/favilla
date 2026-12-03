import type { Message, ToolResultPart } from '../types';
import { commandFamilyKey } from '../tools/failure-context';
import { oneLine } from '../util/text';

const code = /\.(?:tsx?|m?js|py|go|rs)$/i;
const declaration = /^([+-])((?:export (?:default )?(?:async )?(?:function|class|interface|type|const)|pub (?:async )?(?:fn|struct|enum))\s+([\w$]+))/;

/** Derive durable facts from completed calls. A failed or partial edit's input is not evidence. */
export function extractHardInvariants(messages: Message[], full: (r: ToolResultPart) => string, display?: (r: ToolResultPart) => ToolResultPart['display']): string[] {
  const results = new Map<string, ToolResultPart>();
  for (const m of messages) if (!m.replay) for (const p of m.parts) if (p.type === 'tool_result') results.set(p.callId, p);
  const exports = new Map<string, { firstSign: string; currentSign: string; description: string }>();
  const commands = new Map<string, { label: string; failures: number; other: boolean; lastSeq: number }>();
  const multiCompacted = messages.filter((m) => m.origin === 'compaction').length >= 2;
  let shellSeq = 0;
  for (const m of messages) {
    if (m.role !== 'assistant' || m.replay) continue;
    for (const c of m.parts) {
      if (c.type !== 'tool_call') continue;
      const r = results.get(c.id), i = (c.input ?? {}) as Record<string, unknown>;
      if (/^(shell|bash|exec_command|run|run_command|terminal)$/i.test(c.name)) {
        const cmd = String(i.command ?? i.cmd ?? '').trim(), cwd = String(i.workdir ?? i.cwd ?? '.');
        if (!cmd) continue;
        shellSeq++;
        const family = commandFamilyKey(cwd, cmd, 'shell') ?? `${cwd}::${cmd.replace(/\s+/g, ' ')}`;
        const item = commands.get(family) ?? { label: oneLine(cmd, 100), failures: 0, other: false, lastSeq: shellSeq };
        item.lastSeq = shellSeq;
        const exit = r?.display?.kind === 'terminal' ? r.display.exitCode : r && /(?:\[exit |exit code:? )(-?\d+)\b/i.exec(full(r))?.[1];
        if (exit != null && Number(exit) !== 0) item.failures++;
        else item.other = true; // Unknown or successful: not a proven dead end.
        commands.set(family, item);
        continue;
      }
      if (!r || !/^(?:edit|MultiEdit|str_replace|replace|apply_patch|patch)$/i.test(c.name)) continue;
      const changes = new Map<string, { sign: string; description: string }>();
      const record = (file: string, line: string) => {
        if (!code.test(file)) return;
        const match = declaration.exec(line);
        if (!match) return;
        const key = `${file}:${match[3]}`, previous = changes.get(key);
        const sign = previous && previous.sign !== match[1] ? '' : match[1];
        changes.set(key, { sign, description: `${file}: ${match[1]}${match[2]}` });
      };
      const actual = r.display ?? (r.displayBlob ? display?.(r) : undefined);
      if (actual?.kind === 'diff') {
        for (const f of actual.files) for (const line of f.patch.split('\n')) record(f.movedTo ?? f.path, line);
      } else if (!r.displayBlob && !r.isError && !/nothing to change|nothing was written|send only the edit/i.test(full(r))) {
        if (/patch/i.test(c.name)) {
          let file = '';
          for (const line of String(i.patch ?? i.input ?? '').split(/\r?\n/)) {
            const marker = /^\*\*\* (?:Add File|Update File|Move to): (.+)$/.exec(line);
            if (marker) file = marker[1].trim();
            else record(file, line);
          }
        } else {
          const file = String(i.path ?? i.file_path ?? '');
          for (const edit of Array.isArray(i.edits) ? i.edits : [i]) {
            if (!edit || typeof edit !== 'object') continue;
            for (const [sign, text] of [['-', edit.old_string ?? edit.old ?? edit.oldString ?? edit.oldText], ['+', edit.new_string ?? edit.new ?? edit.newString ?? edit.newText]]) {
              if (typeof text === 'string') for (const line of text.split('\n')) record(file, sign + line);
            }
          }
        }
      }
      for (const [key, change] of changes) {
        if (!change.sign) continue;
        const prev = exports.get(key);
        if (prev && prev.currentSign !== change.sign) {
          exports.delete(key);
          continue;
        }
        exports.delete(key);
        exports.set(key, {
          firstSign: prev?.firstSign ?? change.sign,
          currentSign: change.sign,
          description: change.description,
        });
      }
    }
  }
  const ledger: string[] = [];
  if (exports.size) ledger.push(`  - Export contract changes: ${[...exports.values()].map((e) => e.description).slice(-6).join('; ')}`);
  const minDeadSeq = multiCompacted ? Math.max(0, shellSeq - 120) : 0;
  const dead = [...commands.values()].filter((c) => c.failures >= 3 && !c.other && c.lastSeq >= minDeadSeq).slice(-4);
  if (dead.length) ledger.push(`  - Dead-end command families (3+ failures, 0 passes): ${dead.map(c => `\`${c.label}\` (${c.failures})`).join('; ')}`);
  return ledger.length ? ['- Hard invariants across compaction:', ...ledger] : [];
}
