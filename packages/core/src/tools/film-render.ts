import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pipeline} from 'node:stream/promises';

export async function encode(args: string[], frames?: AsyncIterable<Buffer>, signal?: AbortSignal) {
  const child = spawn(
      'ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args],
      {windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'], signal});
  let errors = '';
  child.stderr.on('data', chunk => {
    errors = (errors + chunk.toString()).slice(-1600);
  });
  const exit = new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new Error(`ffmpeg: ${errors || `exit ${code}`}`)));
  });
  try {
    if (!frames) child.stdin.end();
    await Promise.all([exit, frames && pipeline(frames, child.stdin, {signal})]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    // On seek/pipe failure the process can still own its chunk on Windows.
    await exit.catch(() => undefined);
  }
}
export const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
type Segment = {
  start: number; count: number; file: string; cacheFile: string
};
interface RenderPlan {
  fps: number;
  from: number;
  blur?: number;
  shutter?: number;
}

export function* shutterTimes({from, fps, blur = 1, shutter = .5}: RenderPlan, frame: number) {
  for (let sub = 0; sub < blur; sub++) yield from + (frame + sub / blur * shutter) / fps;
}

interface SegmentJob extends RenderPlan {
  dir: string;
  cacheDir: string;
  cache: boolean;
  frames: number;
  workers?: number;
  fingerprint: string;
  segmentKey: (start: number, end: number) => Promise<unknown>;
  // Called once per worker, which owns one tab for its whole queue.
  worker: (consume: (render: (segment: Segment) => Promise<void>) => Promise<void>, index: number) => Promise<void>;
  canCache: () => boolean;
}
function linkOrCopy(src: string, dst: string) {
  try {
    fs.linkSync(src, dst);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return;
    fs.copyFileSync(src, dst, fs.constants.COPYFILE_EXCL);
  }
}
export async function renderSegments(job: SegmentJob) {
  const {dir, cacheDir, cache, frames, fps, from} = job;
  if (cache) fs.mkdirSync(cacheDir, {recursive: true});
  const pending: Segment[] = [], concat: string[] = [];
  const stride = Math.max(1, Math.round(2 * fps));
  let hits = 0;
  const started = performance.now();
  for (let start = 0; start < frames; start += stride) {
    const count = Math.min(stride, frames - start), name = `${start}.mp4`, file = path.join(dir, name);
    const key = cache ? await job.segmentKey(from + start / fps, from + (start + count) / fps) : null;
    const cacheFile = path.join(cacheDir, `${digest(['film-v3', job.fingerprint, fps, job.blur ?? 1, job.shutter ?? .5, from, start, count, key])}.mp4`);
    concat.push(`file '${name}'`, `duration ${count / fps}`);
    if (cache && fs.existsSync(cacheFile)) {
      try {
        linkOrCopy(cacheFile, file);
        fs.utimesSync(file, new Date(), new Date());
        hits++;
        continue;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      }
    }
    pending.push({start, count, file, cacheFile});
  }
  const lookupMs = performance.now() - started;
  let next = 0, stopped = false;
  const workers = Math.min(pending.length, job.workers ?? Math.min(3, Math.max(1, Math.floor(os.cpus().length / 4))));
  const results = await Promise.allSettled(Array.from({length: workers}, (_, i) => job.worker(async render => {
    while (!stopped && next < pending.length) {
      const segment = pending[next++];
      try {
        await render(segment);
      } catch (e) {
        stopped = true;
        throw e;
      }
    }
  }, i)));
  for (const result of results)
    if (result.status === 'rejected') throw result.reason;
  if (cache && job.canCache())
    for (const s of pending) linkOrCopy(s.file, s.cacheFile);
  if (cache) {
    const files = fs.readdirSync(cacheDir).filter(n => /^[a-f0-9]{64}\.mp4$/.test(n)).map(n => path.join(cacheDir, n));
    const recent = files.map(file => ({file, time: fs.statSync(file, {throwIfNoEntry: false})?.mtimeMs ?? 0}))
                       .sort((a, b) => b.time - a.time);
    for (const {file} of recent.slice(40)) fs.rmSync(file, {force: true});
  }
  const list = path.join(dir, 'concat.txt');
  fs.writeFileSync(list, concat.join('\n') + '\n');
  return { list, hits, total: hits + pending.length, lookupMs, workers };
}
