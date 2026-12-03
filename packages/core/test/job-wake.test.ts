import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { foregroundWait } from '../src/tools/shell-tools';

// Background commands in a session someone has open, against a scripted server: a command's end comes back as a
// message and wakes the idle session, and a wait in the foreground is turned away with what to do instead.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-job-wake-'));
process.env.FAVILLA_HOME = path.join(home, 'favilla');
const project = path.join(home, 'project');
fs.mkdirSync(project, { recursive: true });
fs.writeFileSync(path.join(project, 'a.ts'), 'export const a = 1;\n');

type Reply = { text?: string; call?: { name: string; args: unknown } };
let plan: Reply[] = [];
let requests = 0;
const reply = (res: http.ServerResponse, r: Reply) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const chunk = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
  if (r.call) {
    chunk({ choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: `c${Math.random().toString(36).slice(2, 8)}`, type: 'function', function: { name: r.call.name, arguments: JSON.stringify(r.call.args) } }] } }] });
    chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
  } else {
    chunk({ choices: [{ index: 0, delta: { role: 'assistant', content: r.text } }] });
    chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
  }
  chunk({ choices: [], usage: { prompt_tokens: 500, completion_tokens: 5 } });
  res.end('data: [DONE]\n\n');
};
const fake = http.createServer((req, res) => {
  let body = '';
  res.on('error', () => {});
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    if (req.url?.endsWith('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return void res.end(JSON.stringify({ data: [{ id: 'm1' }] }));
    }
    requests++;
    return reply(res, plan.shift() ?? { text: 'Done.' });
  });
});

const { createRuntime } = await import('../src/runtime');
let rt: ReturnType<typeof createRuntime>;

beforeAll(async () => {
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
  const port = (fake.address() as AddressInfo).port;
  fs.mkdirSync(process.env.FAVILLA_HOME!, { recursive: true });
  fs.writeFileSync(
    path.join(process.env.FAVILLA_HOME!, 'config.json'),
    JSON.stringify({
      model: 'fake/m1',
      tools: 'favilla',
      guard: { mode: 'off' },
      providers: { fake: { name: 'Fake', api: 'openai-chat', baseUrl: `http://127.0.0.1:${port}/v1`, auth: 'none', local: true, models: { m1: { contextWindow: 64000, family: 'gpt' } } } },
    }),
  );
  rt = createRuntime(project, { interactive: true });
});

afterAll(async () => {
  rt.dispose();
  fake.close();
  await fs.promises.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const textOf = (m: { parts: { type: string; text?: string; content?: unknown }[] }) => m.parts.map((p) => p.text ?? (typeof p.content === 'string' ? p.content : '')).join('');
const until = async (ok: () => boolean, ms = 15_000) => {
  for (const end = Date.now() + ms; !ok() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 100));
};
const build = `node -e "setTimeout(() => console.log('built ok'), 1500)"`;

describe('background commands in an open session', () => {
  it('a command that ends wakes the idle session with its exit code and last lines', async () => {
    plan = [{ call: { name: 'shell', args: { command: build, background: true } } }, { text: 'The build runs in the background.' }, { text: 'The build printed built ok.' }];
    const s = await rt.start({ cwd: project, interactive: true });
    await s.send('Build in the background and tell me how it went.');
    const started = s.messages.flatMap((m) => m.parts).find((p) => p.type === 'tool_result' && p.name === 'shell') as { content: string };
    expect(started.content).toMatch(/Started background job job_1/);
    expect(started.content).toMatch(/wake you if your turn is over/);
    await until(() => s.messages.some((m) => m.role === 'assistant' && textOf(m).includes('printed built ok')));
    const woke = s.messages.find((m) => m.origin === 'harness' && textOf(m).includes('ended with exit code 0'));
    expect(woke && textOf(woke)).toContain('built ok');
    expect(textOf(s.messages.at(-1)!)).toBe('The build printed built ok.');
    const [job] = s.liveState().shellJobs;
    expect(job).toMatchObject({ command: build, state: 'ended', exitCode: 0 });
    rt.close(s.id);
    const reopened = await rt.get(s.id);
    expect(reopened.liveState().shellJobs[0]).toMatchObject({ callId: job.callId, command: build, state: 'previous', lastLine: 'built ok' });
  }, 30_000);

  it('keeps a job running at stop from waking the session, but keeps its report', async () => {
    const s = await rt.start({ cwd: project, interactive: true });
    const command = (gate: string) => `node -e "const fs = require('node:fs'); const timer = setInterval(() => { if (fs.existsSync('${gate}')) { clearInterval(timer); console.log('built ok'); } }, 20);"`;
    const gate = 'finish-stopped-job';
    const nextGate = 'finish-next-job';
    const job = s.jobs.start(command(gate), project);
    const ended = once(job.child, 'close');
    const before = requests;
    try {
      await s.stop();
      expect(job.done).toBe(false);
      fs.writeFileSync(path.join(project, gate), '');
      await ended;
      await s.settled();
      expect(requests).toBe(before);
      expect(s.messages).toHaveLength(0);

      plan = [{ text: 'Noted.' }];
      await s.send('What happened to the build?');
      const asked = s.messages.findLast((m) => m.role === 'user' && m.origin === 'user');
      expect(asked && textOf(asked)).toMatch(/job_1 ended with exit code 0[^]*built ok/);

      const next = s.jobs.start(command(nextGate), project);
      const nextEnded = once(next.child, 'close');
      plan = [{ text: 'The second build succeeded.' }];
      fs.writeFileSync(path.join(project, nextGate), '');
      await nextEnded;
      await s.settled();
      expect(requests).toBe(before + 2);
      expect(s.answer).toBe('The second build succeeded.');
    } finally {
      fs.writeFileSync(path.join(project, gate), '');
      await ended;
    }
  }, 30_000);

  it('a job that outlives the stop wakes the session again once the user has written', async () => {
    const s = await rt.start({ cwd: project, interactive: true });
    const gate = 'finish-outliving-job';
    const job = s.jobs.start(`node -e "const fs = require('node:fs'); const timer = setInterval(() => { if (fs.existsSync('${gate}')) { clearInterval(timer); console.log('built ok'); } }, 20);"`, project);
    const ended = once(job.child, 'close');
    try {
      await s.stop();
      plan = [{ text: 'Still building; I will say when it ends.' }];
      await s.send('Carry on.');
      const before = requests;
      plan = [{ text: 'The build ended well.' }];
      fs.writeFileSync(path.join(project, gate), '');
      await ended;
      await s.settled();
      expect(requests).toBe(before + 1);
      expect(s.answer).toBe('The build ended well.');
    } finally {
      fs.writeFileSync(path.join(project, gate), '');
      await ended;
    }
  }, 30_000);

  it('a command the agent waited on and read to its end wakes nothing more', async () => {
    plan = [
      { call: { name: 'shell', args: { command: `node -e "console.log('quick')"`, background: true } } },
      { call: { name: 'job', args: { id: 'job_1', action: 'wait' } } },
      { text: 'It printed quick.' },
    ];
    const s = await rt.start({ cwd: project, interactive: true });
    await s.send('Run it in the background and wait for it.');
    const before = requests;
    await new Promise((r) => setTimeout(r, 2500));
    expect(requests).toBe(before);
    expect(s.messages.some((m) => m.origin === 'harness' && textOf(m).includes('ended with exit code'))).toBe(false);
    expect(s.messages.some((m) => m.origin === 'harness' && textOf(m).includes('Take it into account before you finish'))).toBe(false);
    expect(s.messages.some((m) => m.parts.some((p) => p.type === 'text' && p.synthetic && !p.text.trim()))).toBe(false);
  }, 30_000);

  it('a wait in the foreground is turned away, with the way to wait instead', async () => {
    plan = [{ call: { name: 'shell', args: { command: 'sleep 30' } } }, { text: 'I will wait in the background instead.' }];
    const s = await rt.start({ cwd: project, interactive: true });
    const t0 = Date.now();
    await s.send('Wait half a minute.');
    expect(Date.now() - t0).toBeLessThan(15_000);
    const result = s.messages.flatMap((m) => m.parts).find((p) => p.type === 'tool_result' && p.name === 'shell') as { content: string; isError?: boolean };
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/Not run: command sleeps\/loops >=10s in foreground/);
    expect(result.content).toMatch(/background: true/);
  }, 30_000);

  it('caps unkeyed job wait in an open session, refuses same-turn re-waiting immediately, and lets the turn pause without stall nudges', async () => {
    const gate = 'finish-no-spin-job';
    fs.rmSync(path.join(project, gate), { force: true });
    const slowCmd = `node -e "const fs = require('node:fs'); for (let i = 1; i <= 50; i++) console.log('line ' + i); const timer = setInterval(() => { if (fs.existsSync('${gate}')) { clearInterval(timer); console.log('FINAL_SUM=42'); } }, 30);"`;
    plan = [
      { call: { name: 'shell', args: { command: slowCmd, background: true } } },
      { call: { name: 'job', args: { id: 'job_1', action: 'wait', timeout_ms: 60_000 } } },
      { call: { name: 'job', args: { id: 'job_1', action: 'wait', timeout_ms: 60_000 } } },
      { text: '评测已在后台运行（job_1），完成后我接着读取结果汇总。' },
    ];
    const s = await rt.start({ cwd: project, interactive: true });
    const t0 = Date.now();
    await s.send('跑一下评测并汇总结果。');
    // 1.5s initial shell peek + 2s capped first wait + 0ms second wait << 15s (not 120s).
    expect(Date.now() - t0).toBeLessThan(12_000);
    const jobResults = s.messages.flatMap((m) => m.parts).filter((p) => p.type === 'tool_result' && p.name === 'job') as { content: string; durationMs?: number }[];
    expect(jobResults).toHaveLength(2);
    expect(jobResults[0].content).toMatch(/still running after 2 s.*do not wait or poll again/);
    expect(jobResults[1].content).toMatch(/already waited in this turn/);
    expect(jobResults[1].durationMs ?? 0).toBeLessThan(500);
    // Pausing with "完成后我接着..." while job_1 runs must NOT trigger stallNudged.
    expect(s.messages.some((m) => m.origin === 'harness' && textOf(m).includes('Do the next step yourself now'))).toBe(false);

    // Now finish the background job: wakeup includes full output log note (>40 lines) and wakes for completion turn.
    plan = [{ text: '评测完成，FINAL_SUM=42。要不要我顺便把结果归档？' }];
    fs.writeFileSync(path.join(project, gate), '1');
    await until(() => s.messages.some((m) => m.role === 'assistant' && textOf(m).includes('FINAL_SUM=42')));
    const woke = s.messages.find((m) => m.origin === 'harness' && textOf(m).includes('ended with exit code 0'));
    expect(woke && textOf(woke)).toContain('full output log:');
    expect(woke && textOf(woke)).toContain('FINAL_SUM=42');
    // Wake turn finished cleanly without inheriting previous turn's tool calls or sending extra continue nudges.
    expect(s.messages.some((m) => m.origin === 'harness' && textOf(m).includes('Do the next step yourself now'))).toBe(false);
    expect(s.messages.some((m) => m.origin === 'harness' && textOf(m).includes('Take it into account before you finish'))).toBe(false);
    fs.rmSync(path.join(project, gate), { force: true });
  }, 30_000);
});

// A headless run (favilla -p) ends with its turn, unless it waits for its background commands (--wait-jobs): then a
// command's end starts the next turn as it does in an open session, and the run lasts until nothing is left to wait on.
describe('background commands in a headless run', () => {
  const headless = () => rt.start({ cwd: project, interactive: false, autonomous: true });

  it('without waiting, the run settles with its turn and the command wakes nothing', async () => {
    plan = [{ call: { name: 'shell', args: { command: build, background: true } } }, { text: 'Started.' }];
    const s = await headless();
    await s.send('Build in the background.');
    await s.settled();
    const started = s.messages.flatMap((m) => m.parts).find((p) => p.type === 'tool_result' && p.name === 'shell') as { content: string };
    expect(started.content).not.toMatch(/wake you/);
    const before = requests;
    await until(() => s.jobs.list().length === 0);
    await new Promise((r) => setTimeout(r, 300));
    expect(requests).toBe(before);
    expect(s.answer).toBe('Started.');
  }, 30_000);

  it('waiting, the run stays up until the command ends and carries on in a turn of its own', async () => {
    plan = [{ call: { name: 'shell', args: { command: build, background: true } } }, { text: 'The build runs; I will look when it ends.' }, { text: 'The build printed built ok.' }];
    const s = await headless();
    s.waitForJobs(Date.now() + 60_000);
    await s.send('Build in the background and tell me how it went.');
    const started = s.messages.flatMap((m) => m.parts).find((p) => p.type === 'tool_result' && p.name === 'shell') as { content: string };
    expect(started.content).toMatch(/wake you if your turn is over/);
    await s.settled();
    const woke = s.messages.find((m) => m.origin === 'harness' && textOf(m).includes('ended with exit code 0'));
    expect(woke && textOf(woke)).toContain('built ok');
    expect(s.answer).toBe('The build printed built ok.');
    expect(s.jobs.list()).toHaveLength(0);
  }, 30_000);

  it('stops waiting at the limit and leaves the command running for the run to stop', async () => {
    const slow = `node -e "setTimeout(() => {}, 20000)"`;
    plan = [{ call: { name: 'shell', args: { command: slow, background: true } } }, { text: 'Started the long one.' }];
    const s = await headless();
    s.waitForJobs(Date.now() + 2500);
    const t0 = Date.now();
    await s.send('Start the long job.');
    const before = requests;
    await s.settled();
    const waited = Date.now() - t0;
    expect(waited).toBeGreaterThanOrEqual(2000);
    expect(waited).toBeLessThan(10_000);
    expect(requests).toBe(before);
    const left = s.jobs.list();
    expect(left).toHaveLength(1);
    s.jobs.kill(left[0].id);
  }, 30_000);
});

describe('what counts as a wait in the foreground', () => {
  it('ignores literal scripts and comments, and counts a pause only in its enclosing loop', () => {
    const node = "node <<'JS'\nfor (const x of xs) { while (x.next()) log(x) }\nfor await (const x of xs) log(x)\nJS";
    expect(foregroundWait(`${node}\nsleep 1`, 'bash')).toBe(1);
    expect(foregroundWait('echo "while true; do sleep 1; done" # sleep 50', 'bash')).toBe(0);
    expect(foregroundWait('while ! curl localhost; do sleep 2; done', 'bash')).toBe(Infinity);
    expect(foregroundWait('for i in 1 2 3; do sleep 5; done', 'bash')).toBe(Infinity);
    expect(foregroundWait('sleep 3; while ready; do true; done; sleep 1', 'sh')).toBe(4);
    expect(foregroundWait('sleep 4; sleep 4; sleep 4', 'bash')).toBe(12);
    expect(foregroundWait('while ($true) { Start-Sleep 1 }', 'powershell')).toBe(Infinity);
    expect(foregroundWait('foreach ($x in $xs) { if ($x) { Write-Output $x } }; Start-Sleep 1', 'pwsh')).toBe(1);
    expect(foregroundWait('do { Start-Sleep 2 } while ($true)', 'pwsh')).toBe(Infinity);
    expect(foregroundWait('for /l %i in (1,1,3) do (echo %i & timeout /t 2)', 'cmd')).toBe(Infinity);
    expect(foregroundWait('for /l %i in (1,1,3) do echo %i & timeout /t 1', 'cmd')).toBe(1);
    expect(foregroundWait('node <<EOF\nwhile (x) sleep 2', 'bash')).toBe(Infinity);
    expect(foregroundWait('bash -c \"sleep 12\"', 'bash')).toBe(12);
  });
  it('adds up the pauses of the shells it knows, and a pause in a loop is a wait of unknown length', () => {
    expect(foregroundWait('sleep 30')).toBe(30);
    expect(foregroundWait('npm start & sleep 2 && curl localhost:3000')).toBe(2);
    expect(foregroundWait('sleep 1m')).toBe(60);
    expect(foregroundWait('Start-Sleep -Seconds 15')).toBe(15);
    expect(foregroundWait('Start-Sleep 12')).toBe(12);
    expect(foregroundWait('Start-Sleep -Milliseconds 500')).toBe(0.5);
    expect(foregroundWait('timeout /t 20 /nobreak')).toBe(20);
    expect(foregroundWait('ping -n 11 127.0.0.1 > nul')).toBe(11);
    expect(foregroundWait('until curl -s localhost:3000; do sleep 2; done')).toBe(Infinity);
    expect(foregroundWait('while ($true) { Start-Sleep 5 }')).toBe(Infinity);
    // Words that only look like a loop, and loops that never pause.
    expect(foregroundWait('git commit -m "fix for the bug" && sleep 3')).toBe(3);
    expect(foregroundWait('for f in *.txt; do wc -l "$f"; done')).toBe(0);
    expect(foregroundWait('timeout 60 go test ./...')).toBe(0);
    expect(foregroundWait('python -c "import time; time.sleep(30)"')).toBe(0);
  });
});
