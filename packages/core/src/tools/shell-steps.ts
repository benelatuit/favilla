import { randomBytes } from 'node:crypto';
import type { TerminalStep } from '../types';
import { cleanTerminal, decodeOutput } from '../util/text';
import type { ShellInfo } from './shell';
import { shellSpans, type Span } from './shell-syntax';

const shFunctions = ['s', 'e'].map(k => `__fv_${k}() { local s=$?; printf '\\033]6973;%s;${k};%s${k === 'e' ? ';%s' : ''}\\007' "$__fv_k" "$1" ${k === 'e' ? '"$s"' : ''}; printf '\\033]6973;%s;${k};%s${k === 'e' ? ';%s' : ''}\\007' "$__fv_k" "$1" ${k === 'e' ? '"$s"' : ''} >&2; return "$s"; }`).join('\n');

// Extents are UTF-16 offsets, as are String.slice and the positions sent to the client.
const psScript = `
$__fv_text=& {
 $t=$env:FAVILLA_COMMAND; Remove-Item Env:FAVILLA_COMMAND
 $errs=$null; $ast=[Management.Automation.Language.Parser]::ParseInput($t,[ref]$null,[ref]$errs)
 $a=@($ast.EndBlock.Statements)
 if ($errs.Count -or $a.Count -lt 2 -or $ast.ParamBlock -or $ast.BeginBlock -or $ast.ProcessBlock -or $ast.UsingStatements.Count) { return $t }
 for ($i=$a.Count-1;$i -ge 0;$i--) {
   $n=$i+1; $x=$a[$i].Extent
   __fv_mark ('p;'+$n+';'+$x.StartOffset+';'+$x.EndOffset)
   $end=if ($n -eq $a.Count) { '; $__fv_lastOK=$?; __fv_e '+$n+' $__fv_lastOK' } else { '; __fv_e '+$n+' $?' }
   $t=$t.Insert($x.EndOffset,$end).Insert($x.StartOffset,('__fv_s '+$n+'; '))
 }
 return ($t+[char]10+'if (!$__fv_lastOK) { exit 1 }')
}
. ([scriptblock]::Create($__fv_text))`;
const psFunctions = `
 function __fv_mark($m) { $v=[string][char]27+']6973;'+$env:__fv_k+';'+$m+[char]7; [Console]::Out.Write($v); [Console]::Error.Write($v) }
 function __fv_s($n) { $global:LASTEXITCODE=0; __fv_mark ('s;'+$n) }
 function __fv_e($n,$ok) { $code=if (!$ok) { 1 } else { $global:LASTEXITCODE }; __fv_mark ('e;'+$n+';'+$code) }
`;

export function prepareSteps(shell: ShellInfo, command: string) {
  if (shell.kind === 'cmd' || !/[\n;&]/.test(command) || /\b__fv_\w+/.test(command)) return;
  let spans: Span[] | undefined, script: string, original: string | undefined;
  if (shell.kind === 'pwsh' || shell.kind === 'powershell') {
    // Interposing a PowerShell function would reset these automatic variables before the next statement reads them.
    if (/\$\?|\$LASTEXITCODE\b|^\s*#requires\b/im.test(command)) return;
    script = psFunctions + psScript; original = command;
  } else {
    spans = shellSpans(command);
    if (!spans) return;
    let pos = 0;
    script = shFunctions + '\n';
    for (const [i, s] of spans.entries()) {
      script += command.slice(pos, s.from) + `{ __fv_s ${i + 1}; ` + command.slice(s.from, s.to) + `\n__fv_e ${i + 1}; }`;
      pos = s.to;
    }
    script += command.slice(pos);
  }
  const key = randomBytes(16).toString('hex');
  return { script, env: { __fv_k: key, ...(original !== undefined ? { FAVILLA_COMMAND: original } : {}) }, reader: new StepReader(key, spans) };
}

type Entry = { step: TerminalStep; tail?: Buffer; ambiguous?: boolean };
const empty = Buffer.alloc(0);
export class StepReader {
  private entries: Entry[] = [];
  private prefix: Buffer;
  private pipes = [0, 1].map(() => ({ pending: empty as Buffer, active: new Set<number>() }));
  constructor(key: string, spans?: Span[]) {
    this.prefix = Buffer.from(`\x1b]6973;${key};`);
    spans?.forEach((s, i) => this.define(i + 1, s.from, s.to));
  }
  private define(n: number, from: number, to: number) {
    this.entries[n - 1] ??= { step: { n, from, to, state: 'not-run' } };
  }
  /** Parse the byte protocol before decoding or writing any output. Each pipe has its own cursor. */
  push(pipe: number, input: Buffer, emit: (bytes: Buffer) => void) {
    const p = this.pipes[pipe];
    let d = p.pending.length ? Buffer.concat([p.pending, input]) : input;
    p.pending = empty;
    const data = (b: Buffer) => {
      if (!b.length) return;
      emit(b);
      for (const n of p.active) {
        const e = this.entries[n - 1];
        if (p.active.size > 1) e.ambiguous = true;
        else if (!e.ambiguous) e.tail = b.length >= 4096 || !e.tail ? b.subarray(-4096) : Buffer.concat([e.tail.subarray(b.length - 4096), b]);
      }
    };
    while (d.length) {
      const i = d.indexOf(27);
      if (i < 0) { data(d); return; }
      data(d.subarray(0, i)); d = d.subarray(i);
      const len = Math.min(d.length, this.prefix.length);
      if (!d.subarray(0, len).equals(this.prefix.subarray(0, len))) { data(d.subarray(0, 1)); d = d.subarray(1); continue; }
      const end = d.indexOf(7, len);
      if (end < 0 && d.length < this.prefix.length + 64) { p.pending = d; return; }
      const m = end >= 0 && end < this.prefix.length + 64 && /^([sep]);(\d+)(?:;(-?\d+))?(?:;(\d+))?$/.exec(d.toString('ascii', len, end));
      if (!m) { data(d.subarray(0, 1)); d = d.subarray(1); continue; }
      const n = Number(m[2]);
      if (m[1] === 'p') this.define(n, Number(m[3]), Number(m[4]));
      const e = this.entries[n - 1];
      if (e && m[1] === 's') { p.active.add(n); if (e.step.state === 'not-run') e.step.state = 'stopped'; }
      if (e && m[1] === 'e') { p.active.delete(n); e.step.exitCode = Number(m[3]); e.step.state = e.step.exitCode ? 'failed' : 'ok'; }
      d = d.subarray(end + 1);
    }
  }
  finish(code: number | null, emit: (bytes: Buffer) => void): TerminalStep[] | undefined {
    for (const p of this.pipes) if (p.pending.length && (p.pending.length < 2 || !this.prefix.subarray(0, Math.min(p.pending.length, this.prefix.length)).equals(p.pending.subarray(0, this.prefix.length)))) emit(p.pending);
    if (this.entries.length < 2) return;
    return this.entries.map(({ step, tail, ambiguous }) => {
      if (step.state === 'stopped' && code !== null) step.exitCode = code;
      if ((step.state === 'failed' || step.state === 'stopped') && tail && !ambiguous) {
        let text = cleanTerminal(decodeOutput(tail)).trimEnd().split('\n').slice(-20).join('\n');
        while (Buffer.byteLength(text) > 4096) text = text.slice(1);
        if (text) step.tail = text;
      }
      return step;
    });
  }
}
