import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { detectShell, runShell } from '../src/tools/shell';
import { shellTool } from '../src/tools/shell-tools';
import { shellSpans } from '../src/tools/shell-syntax';
import { StepReader } from '../src/tools/shell-steps';
import type { ToolContext } from '../src/tools/types';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-steps-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
const run = (cmd: string, shell = 'bash') => runShell(detectShell(shell), cmd, { cwd: dir, signal: new AbortController().signal, logFile: path.join(dir, 'result'), timeoutMs: 15000, steps: true });

describe('foreground command results', () => {
  it('maps offsets to the original, keeps OR and heredoc intact, and reports only the failing tail', async () => {
    const lines = ['echo 一', 'true', 'false || echo fallback', "bash <<'EOF'\nprintf 'problem\\n' >&2\nexit 4\nEOF"];
    const cmd = lines.join('\n');
    const r = await run(cmd);
    expect(r.steps?.map(s => cmd.slice(s.from, s.to))).toEqual(lines);
    expect(r.steps?.map(s => [s.n, s.state, s.exitCode, s.tail])).toEqual([[1,'ok',0,undefined],[2,'ok',0,undefined],[3,'ok',0,undefined],[4,'failed',4,'problem']]);
    expect(r.exitCode).toBe(4);
  });
  it('distinguishes short circuit, exit and errexit, and preserves the previous status', async () => {
    expect((await run('true && false && echo skipped')).steps?.map(s => s.state)).toEqual(['ok','failed','not-run']);
    expect((await run('set -e; false; echo skipped')).steps?.map(s => [s.state,s.exitCode])).toEqual([['ok',0],['stopped',1],['not-run',undefined]]);
    expect((await run('echo starting; exit 3; echo skipped')).steps?.[1]).toMatchObject({state:'stopped',exitCode:3});
    expect((await run('false; echo $?')).output.trim()).toBe('1');
    expect((await run('echo simple')).steps).toBeUndefined();
  });
  it('leaves compound commands whole, ignoring comments, here text, continuations and nested lists', () => {
    for (const unit of ['if true; then echo ok; fi', 'for i in a b; do echo "$i"; done', 'case x in x) echo yes;; esac','f() { :; :; }', '(true; false)', 'echo $(true; false)', 'echo `true; false`', '[[ a == a && b == b ]]', '((1 && 2))', 'echo \\\n ok', 'echo "a;b" | cat']) {
      const cmd = `# prelude\n${unit} # comment\n\necho last`;
      expect(shellSpans(cmd)?.map(s => cmd.slice(s.from,s.to)),unit).toEqual([unit,'echo last']);
    }
    expect(shellSpans("echo first; echo 'broken")).toBeUndefined();
  });
  it('cleans markers split at every byte and tracks each pipe independently', () => {
    const reader = new StepReader('test',[{from:0,to:1},{from:2,to:3}]);
    const output: Buffer[]=[];
    const push=(p:number,s:string)=>{ for (const b of Buffer.from(s)) reader.push(p,Buffer.from([b]),x=>output.push(x)); };
    const mark=(m:string)=>`\x1b]6973;test;${m}\x07`;
    push(0,mark('s;1')+'one'+mark('e;1;0')+mark('s;2')+'two'+mark('e;2;2'));
    push(1,mark('s;1')+'late'+mark('e;1;0')+mark('s;2')+'err'+mark('e;2;2'));
    expect(reader.finish(2,x=>output.push(x))?.map(s=>s.tail)).toEqual([undefined,'twoerr']);
    expect(Buffer.concat(output).toString()).toBe('onetwolateerr');
  });
  it('keeps protocol bytes out of progress, model content, display and the disk log', async () => {
    let progress='';
    const ctx={ cwd:dir, shell:detectShell(), config:{memoryGuard:false}, signal:new AbortController().signal,outputDir:dir,callId:'fold',outputChars:900,progress:(s:string)=>{progress+=s;} } as ToolContext;
    const command="printf 'example line\\n%.0s' {1..2000}; echo last >&2; false";
    const r=await shellTool.execute({command},ctx);
    expect(r.display?.kind).toBe('terminal');
    if(r.display?.kind!=='terminal') throw new Error('No terminal result');
    expect(r.display.steps).toHaveLength(3);
    for(const text of [progress,r.content,r.display.output,fs.readFileSync(r.display.logPath!,'utf8')]) {expect(text).toContain('last');expect(text).not.toContain('6973;');}
  });
  for(const kind of ['pwsh','powershell'] as const) it.skipIf(detectShell(kind).kind!==kind || (kind==='pwsh' && !process.env.PATH?.toLowerCase().includes('powershell') && process.platform!=='win32'))(`uses ${kind} statement extents, including compound statements`,async()=>{
    const lines=['Write-Output "first; line"','if ($true) { Write-Output second }','exit 3'];
    const r=await run(lines.join('\n'),kind);
    expect(r.steps?.map(s=>lines.join('\n').slice(s.from,s.to)),r.output).toEqual(lines);
    expect(r.steps?.map(s=>s.state)).toEqual(['ok','ok','stopped']);
    expect(r.exitCode).toBe(3);
  });
});
