import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { ShellJobRun } from '../src/types';
import { jobTool } from '../src/tools/shell-tools';
import type { ToolContext } from '../src/tools/types';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-shell-panel-'));
process.env.FAVILLA_HOME = home;
fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ model: 'fake/m1', providers: { fake: { api: 'openai-chat', baseUrl: 'http://127.0.0.1:9/v1', auth: 'none', local: true, models: { m1: { contextWindow: 32000 } } } } }));
const { createRuntime } = await import('../src/runtime');
const { startServer } = await import('../src/server/server');
const rt = createRuntime(home);
let server: Awaited<ReturnType<typeof startServer>>;
beforeAll(async () => { server = await startServer({ runtime: rt, token: 'test' }); });
afterAll(async () => {
  await server.close();
  rt.dispose();
  await fs.promises.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
function request(session: string, route: string, body?: object, auth = true) {
  return fetch(new URL(`/api/sessions/${session}/${route}`, server.url), {
    method: body ? 'POST' : 'GET', headers: { ...(auth && { Authorization: 'Bearer test' }), 'Content-Type': 'application/json' }, body: body && JSON.stringify(body),
  });
}

it('streams a bounded preview, reads without consuming, and stops only the addressed job', async () => {
  const s = await rt.start({ cwd: home });
  const other = await rt.start({ cwd: home });
  const events: ShellJobRun[] = [];
  s.on(e => { if (e.type === 'shell.jobs') events.push(e.jobs[0]); });
  const cmd = `node -e "for(let i=0;i<500;i++)console.log('line'+i);console.log(String.fromCharCode(27)+'[31m'+'x'.repeat(250)+'中文'+String.fromCharCode(27)+'[0m');process.stdin.resume()"`;
  const j = s.jobs.start(cmd, home, 'tool-a', cmd + ' &');
  const closed = once(j.child, 'close');
  try {
    expect(events[0]).toMatchObject({ ownerSessionId: s.id, jobId: j.id, callId: 'tool-a', parentCallId: null, command: cmd + ' &', started: j.started, state: 'running', killed: false, ended: null, exitCode: null, lastLine: '' });
    await vi.waitFor(() => expect(events.at(-1)?.lastLine).toBe('x'.repeat(238) + '中文'), { timeout: 8000 });
    expect(events.length).toBeLessThan(8);
    expect((await (await request(s.id, '')).json() as { live: { shellJobs: ShellJobRun[] } }).live.shellJobs).toEqual(s.liveState().shellJobs);
    expect((await request(s.id, `job-output?jobId=${j.id}`, undefined, false)).status).toBe(401);
    expect((await request(s.id, 'stop-job', { jobId: j.id }, false)).status).toBe(401);
    expect((await request(other.id, `job-output?jobId=${j.id}&ownerSessionId=${s.id}`)).status).toBe(404);
    expect((await request(other.id, 'stop-job', { jobId: j.id, ownerSessionId: s.id })).status).toBe(404);
    expect((await request(s.id, 'stop-job')).status).toBe(405);
    expect((await request(s.id, `job-output?jobId=${j.id}&lines=0`)).status).toBe(400);
    expect((await request(s.id, `job-output?jobId=${j.id}&bytes=65537`)).status).toBe(400);
    const tail = () => request(s.id, `job-output?jobId=${j.id}&lines=1&bytes=5`).then(r => r.json());
    expect(await tail()).toEqual({ state: 'running', output: '文', truncated: true });
    expect(s.jobs.read(j.id).output).toContain('line0\n');
    expect(await tail()).toEqual({ state: 'running', output: '文', truncated: true });
    await request(s.id, 'abort', {});
    expect(j.killed).toBeFalsy();
    expect((await request(s.id, 'stop-job', { jobId: j.id })).status).toBe(202);
    await closed;
    expect(events.at(-1)).toMatchObject({ state: 'ended', killed: true, ended: expect.any(Number), exitCode: j.child.exitCode });
    expect((await (await request(s.id, '')).json() as { live: { shellJobs: ShellJobRun[] } }).live.shellJobs).toEqual([events.at(-1)]);
    expect((await request(s.id, 'stop-job', { jobId: j.id })).status).toBe(409);
    expect(await tail()).toEqual({ state: 'ended', output: '文', truncated: true });
    rt.close(s.id);
    const opened = await rt.get(s.id);
    expect(opened.liveState().shellJobs).toMatchObject([{ jobId: j.id, state: 'previous', killed: true, started: null, exitCode: null, ended: null }]);
    expect(await tail()).toEqual({ state: 'previous', output: '文', truncated: true });
    expect((await request(s.id, 'stop-job', { jobId: j.id })).status).toBe(409);
  } finally { await s.jobs.disposeAll(); }
}, 20000);

it('distinguishes a failed command from a tool stop and session cleanup after reopening', async () => {
  const s = await rt.start({ cwd: home });
  const failed = s.jobs.start('exit 1', home);
  await once(failed.child, 'close');
  expect(s.liveState().shellJobs[0]).toMatchObject({ jobId: failed.id, state: 'ended', killed: false, exitCode: 1 });
  const cmd = 'node -e \"process.stdin.resume()\"';
  const byTool = s.jobs.start(cmd, home);
  const stopped = once(byTool.child, 'close');
  await jobTool.execute({ id: byTool.id, action: 'kill' }, { jobs: s.jobs } as ToolContext);
  await stopped;
  expect(s.liveState().shellJobs.at(-1)).toMatchObject({ jobId: byTool.id, state: 'ended', killed: true });
  const byWind = s.jobs.start(cmd, home);
  const wound = once(byWind.child, 'close');
  await s.wind();
  await wound;
  const byClose = s.jobs.start(cmd, home);
  const closed = once(byClose.child, 'close');
  rt.close(s.id);
  await closed;
  const reopened = await rt.get(s.id);
  expect(reopened.liveState().shellJobs).toMatchObject([failed, byTool, byWind, byClose].map(j => ({
    jobId: j.id, state: 'previous', killed: j !== failed,
  })));
}, 20000);

it('keeps the newest twenty prior logs and reads across a rotation while ignoring non-files', async () => {
  const s = await rt.start({ cwd: home });
  const logs = path.join(rt.store.dataDir(s.meta), 'jobs');
  fs.mkdirSync(logs, { recursive: true });
  for (let i = 1; i <= 23; i++) fs.writeFileSync(path.join(logs, `job_${i}.log`), `line ${i}\n`);
  fs.writeFileSync(path.join(logs, 'job_23.old.log'), 'first\nsecond\n');
  fs.mkdirSync(path.join(logs, 'job_99.log'));
  rt.close(s.id);
  const reopened = await rt.get(s.id);
  const rows = reopened.liveState().shellJobs;
  expect(rows.every(j => j.state === 'previous' && j.killed === false)).toBe(true);
  expect(rows.map(j => j.jobId)).toEqual(Array.from({ length: 20 }, (_, i) => `job_${i + 4}`));
  expect(await (await request(s.id, 'job-output?jobId=job_23&lines=2')).json()).toEqual({ state: 'previous', output: 'second\nline 23', truncated: true });
  expect((await request(s.id, 'job-output?jobId=job_1')).status).toBe(200);
  expect((await request(s.id, 'job-output?jobId=job_99')).status).toBe(404);
});
