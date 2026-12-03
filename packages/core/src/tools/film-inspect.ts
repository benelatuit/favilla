import fs from 'node:fs';
import path from 'node:path';
import type {BrowserSession} from './browser';
import type {FilmInput} from './film';
import type {ImagePart} from '../types';
import {scratchDir} from '../prompt/system';
import {displayPath} from '../util/paths';
import type {ToolContext, ToolOutput} from './types';
import {stripTimes} from './film-options';

export async function inspectFrames(
    input: FilmInput, ctx: ToolContext, browser: BrowserSession, frame: (t: number, fmt: 'png') => Promise<Buffer>,
    size: [number, number], seconds: number, out: string): Promise<ToolOutput> {
  const [w, h] = input.crop?.slice(2) ?? size;
  const images: ImagePart[] = [], files: string[] = [];
  const base = input.out ? out : path.join(scratchDir(ctx.cwd), 'film-stills', path.basename(out));
  const prefix = path.join(path.dirname(base), path.parse(base).name);
  const save = (suffix: string, buf: Buffer) => {
    const file = `${prefix}-${suffix}.png`;
    ctx.checkpoints.capture(ctx.turn, file);
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, buf);
    ctx.files.recordWrite(file);
    files.push(displayPath(ctx.cwd, file));
    images.push({type: 'image', mediaType: 'image/png', name: path.basename(file), data: buf.toString('base64')});
  };
  const times = input.stills;
  if (times) {
    if (times.some(t => t > seconds)) throw new Error('stills must lie within the timeline.');
    for (const [i, t] of times.entries()) save(`still-${i + 1}-t${t}s`, await frame(t, 'png'));
  } else {
    const strip = input.strip,
          ts = strip ?
        stripTimes(strip, seconds) :
        Array.from({length: 12}, (_, i) => (input.from ?? 0) + ((input.to ?? seconds) - (input.from ?? 0)) * i / 12);
    const cols = Math.min(ts.length, strip?.cols ?? 4), cell = input.crop ? Math.max(strip ? 480 : 1, w) : 480;
    const width = input.crop ? w : cell, height = Math.max(1, Math.round(h * width / w));
    if (cols * cell > 16384 || Math.ceil(ts.length / cols) * (height + 24) > 16384)
      throw new Error(
          'Strip exceeds the browser image limit; use a smaller crop, fewer frames or a different column count.');
    const cells: string[] = [];
    for (const t of ts)
      cells.push(`<figure><img width="${width}" height="${height}" src="data:image/png;base64,${
          (await frame(t, 'png')).toString('base64')}"><figcaption>t=${Number(t.toFixed(6))}s</figcaption></figure>`);
    const html = `<body style="margin:0;background:#242424;color:white;display:grid;grid-template-columns:repeat(${cols},${
        cell}px);font:14px monospace"><style>figure{margin:0;text-align:center}img{display:block;margin:auto}figcaption{line-height:24px}</style>${
        cells.join('')}</body>`;
    const sheet = await browser.paint(html, {width: cols * cell, height: Math.ceil(ts.length / cols) * (height + 24)});
    save(`${strip ? 'strip' : 'preview'}-t${ts[0]}-${ts.at(-1)}s`, sheet.png);
  }
  return {
    content: `Saved ${files.join(', ')} (${w}x${h} source pixels).`,
    images: ctx.model.vision ? images : undefined,
    attachments: images
  };
}
