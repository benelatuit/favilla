import fs from 'node:fs';
import path from 'node:path';
import { scratchDir } from '../prompt/system';
import type { BrowserSession } from './browser';
import { filmOptions, type FilmOptions } from './film-options';
import { serveProject } from './film-server';
import { probeInit, frameCapture, type FilmPage } from './film-page';
import { inspectFrames } from './film-inspect';
import { readCues, synthesizeSfx, filmAudio } from './film-sfx';
import { digest, encode, renderSegments, shutterTimes } from './film-render';
export type { SfxCue, SfxType } from './film-sfx';
import type { ImagePart } from '../types';
import { displayPath, isInside, resolvePath } from '../util/paths';
import { extractAudioEnvelope } from './audio-envelope';
import { parseCuts } from './watch';
import type { ToolContext, ToolDef, ToolOutput } from './types';

/**
 * A film rendered from a page: the model writes the animation as one timeline, `seek(t)` drawing the frame for time t
 * (canvas, SVG, the DOM; painted pictures as layers), and this renders every frame in the browser at the delivery size
 * and rate and encodes it with its sound. Without it a requested film was painted stills under camera moves, cut every 2.5
 * s: a slideshow a user called PPT (2026-11-02). In a page, lines draw themselves, shapes turn into the next ones,
 * drawings change on twos, type moves with the beat and the camera travels from one scene into the next.
 */

export type FilmArgs = FilmInput;
export interface FilmInput extends FilmOptions {
  /** The animation page in the project (.html). */
  page: string;
  /** The video to write; beside the page by default. */
  out?: string;
  seconds?: number;
  fps?: number;
  size?: [number, number];
  /** The sound to put under it (the music tool's WAV). */
  sound?: string;
  /** Only part of the timeline, in seconds. */
  from?: number;
  to?: number;
  /** Twelve frames across the part as a sheet, instead of a video: for looking while working. */
  preview?: boolean;
  /** Sub-frames averaged into each frame for motion blur (half the frame's time, as a 180° shutter); 1 is none. */
  blur?: number;
  /** Crisp pixel-art animation mode: lossless PNG capture, nearest-neighbor scaling, zero motion blur, and crisp GIF/APNG/WebP/MP4 output. */
  pixel?: boolean;
  /** Integer nearest-neighbor upscale factor (1..16) for pixel animations (e.g. render at 32×32, export 4× as 128×128). */
  scale?: number;
}

const err = (content: string): ToolOutput => ({ content, isError: true });
export const filmTool: ToolDef<FilmInput> = {
  kind: 'draw',
  readOnly: false,
  title: (i, cwd) => `Film ${displayPath(cwd, resolvePath(cwd, i.page))}`,
  async execute(input, ctx: ToolContext): Promise<ToolOutput> {
    try { filmOptions(input); } catch (e) { return err(`Invalid film options: ${(e as Error).message}`); }
    const page = resolvePath(ctx.cwd, input.page);
    const shown = displayPath(ctx.cwd, page);
    if (!/\.html?$/i.test(page) || !fs.existsSync(page)) return err(`${shown}: give the animation page, an .html file of the project that defines seek(t).`);
    const browser = ctx.browser?.();
    if (!browser) return err('Rendering a film needs Chrome, Chromium or Edge, and none was found (Settings > Tools sets its path).');
    // Size and rate: as asked, else the cut list beside the page, else 1920x1080 at 24.
    const cutsFile = ['cuts.yaml', 'cuts.yml', 'cuts.json'].map((f) => path.join(path.dirname(page), f)).find((f) => fs.existsSync(f));
    let cuts: ReturnType<typeof parseCuts> | undefined;
    try {
      cuts = cutsFile ? parseCuts(fs.readFileSync(cutsFile, 'utf8')) : undefined;
    } catch {
      cuts = undefined;
    }
    const out = resolvePath(ctx.cwd, input.out ?? page.replace(/\.html?$/i, '.mp4'));
    const ext = path.extname(out).toLowerCase();
    const isGif = ext === '.gif';
    const isApng = ext === '.apng';
    const isWebp = ext === '.webp';
    const pixelScale = Math.max(1, Math.min(16, Math.round(Number(input.scale ?? 1))));
    const pixelMode = Boolean(input.pixel) || pixelScale > 1;
    const lossless = pixelMode || isGif || isApng || isWebp;
    const [w, h] = input.size ?? cuts?.size ?? (pixelMode ? [320, 180] : [1920, 1080]);
    const fps = input.fps ?? cuts?.fps ?? (pixelMode ? 12 : 24);
    const minSide = lossless ? 16 : 64;
    const minFps = lossless ? 1 : 6;
    if (!(w >= minSide && h >= minSide && w <= 3840 && h <= 2160 && fps >= minFps && fps <= 60)) {
      return err(`size is ${minSide}-3840 by ${minSide}-2160 and fps ${minFps}-60.`);
    }
    const root = path.resolve(ctx.cwd);
    if (!isInside(fs.realpathSync(root), fs.realpathSync(page))) return err(`${shown} is outside the project.`);
    const sound = input.sound ? resolvePath(ctx.cwd, input.sound) : undefined;
    if (sound && !fs.existsSync(sound)) return err(`${displayPath(ctx.cwd, sound)} was not found.`);
    if (input.crop && (input.crop[0]+input.crop[2]>w || input.crop[1]+input.crop[3]>h || !(input.stills || input.strip || input.preview))) return err('crop must fit within the native inspection frame.');
    if (Number(!!input.stills)+Number(!!input.strip)+Number(!!input.preview)>1) return err('Choose one of stills, strip or preview.');
    const voice = input.voice ? resolvePath(ctx.cwd,input.voice) : undefined;
    if (voice && !fs.existsSync(voice)) return err(`${displayPath(ctx.cwd,voice)} was not found.`);
    const audioEnvelope = sound ? await extractAudioEnvelope(sound, { fps }) : null;
    const server = await serveProject(root, page, audioEnvelope);
    const url = `${server.base}/${path.relative(root, page).split(path.sep).map(encodeURIComponent).join('/')}`;
    const blur = pixelMode ? 1 : Math.max(1, Math.min(8, Math.round(input.blur ?? 1)));
    const captureFmt: 'png' | 'jpeg' = lossless ? 'png' : 'jpeg';
    const transparent = isGif || isApng || isWebp || (pixelMode && Boolean(input.preview));
    const warn = (msg: string) => { if (server.warnings.size < 32) server.warnings.add(msg.slice(0,400)); };
    const viewport = { width:w, height:h, transparent, initScript: probeInit, warn };
    let temp: string | undefined;
    const initialize = async ({ evaluate }: FilmPage) => {
        if (audioEnvelope) await evaluate(`window.__FAVILLA_AUDIO__ = ${JSON.stringify(audioEnvelope)}; void 0`);
        return (await evaluate(
          `(async () => {
            if (window.ready && typeof window.ready.then === 'function') await Promise.race([window.ready, new Promise(r => setTimeout(r, 60000))]);
            await document.fonts.ready;
            const v = window.duration;
            const positive = x => (typeof x === 'number' || typeof x === 'string') && Number.isFinite(+x) && +x > 0 ? +x : null;
            const seconds = positive(v) ?? positive(typeof duration === 'undefined' ? null : duration) ?? positive(typeof DURATION === 'undefined' ? null : DURATION);
            const observed = !('duration' in window) ? 'absent' : typeof v === 'string' ? 'string ' + JSON.stringify(v.slice(0, 80)) : typeof v === 'number' ? 'number ' + v : v === null ? 'null' : typeof v;
            return { seek: typeof window.seek, duration: seconds, observed, events: window.filmEvents ?? window.sfxEvents };
          })()`,
          90_000,
        )) as { seek: string; duration: number | null; observed: string; events?: unknown };
    };
    const render = (browser: BrowserSession) => browser.withPage(url, viewport, async (tab): Promise<ToolOutput> => {
        const info = await initialize(tab);
        if (info.seek !== 'function') return err(`${shown} defines no seek(t): set window.seek = (t) => { ...draw the frame for time t... } in the page. It may return a promise.`);
        const inspectionEnd = input.stills ? Math.max(1 / fps, ...input.stills) : input.strip ? Math.max(1 / fps, input.strip.to) : undefined;
        const seconds = input.seconds ?? info.duration ?? cuts?.duration ?? audioEnvelope?.duration ?? input.to ?? inspectionEnd;
        if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) {
          const cutInfo = cutsFile ? `${path.basename(cutsFile)}: ${!cuts ? 'unreadable' : cuts.duration ?? 'no positive duration'}` : 'no adjacent cuts file';
          return err(`${shown}: expected a positive duration. Call seconds: ${input.seconds ?? 'not supplied'}, window.duration: ${info.observed}, ${cutInfo}, call to: ${input.to ?? 'not supplied'}. Pass seconds: <seconds> in this call, or set window.duration = <seconds> in the page. A top-level const does not create a window property.`);
        }
        const from = Math.max(0, input.from ?? 0);
        const to = Math.min(seconds, input.to ?? seconds);
        if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) return err('from and to must select a positive interval.');
        const frameAt = frameCapture(tab,warn,input.crop);
        if (input.stills || input.strip || (input.crop && input.preview)) return inspectFrames({ ...input,from,to },ctx,browser,frameAt,[w,h],seconds,out);
        if (input.preview) {
          // Compact 4×3 sheet (<= 1006px wide) with native 0..w × 0..h coordinate ticks so layout/clipping checks stay sharp at ~60% fewer vision tokens.
          const shots: Buffer[] = [];
          const mime = lossless ? 'image/png' : 'image/jpeg';
          for (let i = 0; i < 12; i++) shots.push(await frameAt(from + ((to - from) * i) / 12, captureFmt));
          const cellW = pixelMode && w < 240 ? w * Math.max(1, Math.floor(240 / w)) : 240;
          const imgH = Math.max(1, Math.round((cellW * h) / w));
          const cellH = imgH + 20;
          const pixCss = pixelMode ? 'image-rendering:pixelated;image-rendering:crisp-edges;' : '';
          const bgCss = transparent ? 'background:repeating-conic-gradient(#d8dce0 0 25%,#f3f4f6 0 50%) 0 0/12px 12px;' : '';
          const cells = shots
            .map((b, i) => {
              const tSec = (from + ((to - from) * i) / 12).toFixed(2);
              const xRule = i < 4 ? `<div class="xr"><span>0</span><span>${Math.round(w / 2)}</span><span>${w}</span></div>` : '';
              const yRule = i % 4 === 0 ? `<div class="yr"><span>0</span><span>${Math.round(h / 2)}</span><span>${h}</span></div>` : '';
              return `<figure>${xRule}<div class="frame">${yRule}<img src="data:${mime};base64,${b.toString('base64')}"></div><figcaption>#${i + 1} · ${tSec}s</figcaption></figure>`;
            })
            .join('');
          const padLeft = 28;
          const padTop = 18;
          const sheetWidth = padLeft + cellW * 4 + 8 * 3 + 12;
          const sheetHeight = padTop + (cellH + 14) * 3 + 12;
          const sheet = await browser.paint(
            `<!doctype html><html><body style="margin:0;background:#f7f7f5;font:11px ui-monospace,SFMono-Regular,Consolas,monospace;color:#333"><style>.grid{display:grid;grid-template-columns:repeat(4,${cellW}px);gap:8px;padding:${padTop}px 12px 12px ${padLeft}px}figure{margin:0;position:relative}.xr{display:flex;justify-content:space-between;font-size:9px;color:#666;line-height:1;margin-bottom:2px}.frame{position:relative;outline:1px solid #d5d5d0}.yr{position:absolute;left:-26px;top:0;height:${imgH}px;width:24px;display:flex;flex-direction:column;justify-content:space-between;text-align:right;font-size:9px;color:#666;line-height:1}img{width:${cellW}px;height:${imgH}px;display:block;${pixCss}${bgCss}}figcaption{color:#444;padding-top:3px;font-size:10px}</style><div class="grid">${cells}</div></body></html>`,
            { width: sheetWidth, height: sheetHeight },
          );
          const images: ImagePart[] = [{ type: 'image', mediaType: 'image/png', data: sheet.png.toString('base64'), name: `${path.basename(page)} preview` }];
          const topHits = audioEnvelope?.onsets.slice().sort((a, b) => b.strength - a.strength).slice(0, 8).sort((a, b) => a.t - b.t).map(o => `${o.t.toFixed(2)}s`).join(', ');
          const audioNote = audioEnvelope ? ` Soundtrack analyzed (${audioEnvelope.duration.toFixed(1)}s, ~${audioEnvelope.bpm} BPM, ${audioEnvelope.onsets.length} transient hits; top hits at ${topHits || 'none'} — m.audio(t) is live).` : '';
          return { content: `Twelve frames of ${shown} from ${from.toFixed(2)} to ${to.toFixed(2)} s, ${w}x${h}${pixelMode ? ' (pixelated lossless)' : ''} (compact ${sheetWidth}x${sheetHeight} sheet with 0..${w} × 0..${h} native coordinate ticks)${ctx.model.vision ? ' (attached)' : ''}. A sheet shows the look and exact native coordinates, not full-speed motion: render the part as a video or GIF/APNG and watch it.${audioNote}`, images: ctx.model.vision ? images : undefined };
        }
        ctx.checkpoints.capture(ctx.turn, out);
        fs.mkdirSync(path.dirname(out), { recursive: true });
        const frames = Math.max(1, Math.round((to-from)*fps));
        // Keep the legacy long-shutter serial path for callers requesting 5–8 samples.
        const segmented = ext === '.mp4' && frames >= 48 && blur <= 4;
        const plan = { from, fps, blur, shutter: .5 };
        const vfChain: string[] = [];
        // Average decoded RGB planes in the worker's native FFmpeg filter, before H.264 encoding.
        if (segmented && blur > 1) vfChain.push('format=gbrp');
        if (blur > 1) vfChain.push(`tmix=frames=${blur},select='eq(mod(n\\,${blur})\\,${blur - 1})',setpts=N/(${fps}*TB)`);
        if (pixelScale > 1) vfChain.push(`scale=iw*${pixelScale}:ih*${pixelScale}:flags=neighbor`);
        const outW = w * pixelScale;
        const outH = h * pixelScale;
        const started = Date.now();
        const mp4 = !isGif && !isApng && !isWebp;
        const cues = mp4 ? readCues(input.sfx ?? info.events,ctx.cwd) : [];
        if (segmented || cues.length) {
          const scratch = scratchDir(ctx.cwd); fs.mkdirSync(scratch,{recursive:true}); temp = fs.mkdtempSync(path.join(scratch,'film-render-'));
        }
        let foley: string | undefined;
        if (cues.length) { foley = path.join(temp!,'foley.wav'); fs.writeFileSync(foley,synthesizeSfx(cues,frames/fps,from)); }
        const mixed = voice || foley ? filmAudio(sound,voice,foley,from,frames/fps) : {
          inputs: sound ? ['-ss',from.toFixed(6),'-i',sound] : [],
          maps: sound ? ['-map','1:a:0','-c:a','aac','-b:a','192k','-ar','48000','-shortest'] : [],
        };
        let args: string[];
        if (isGif) {
          const pre = vfChain.length ? `${vfChain.join(',')},` : '';
          const dither = pixelMode ? 'none' : 'bayer:bayer_scale=3';
          args = [
            '-f', 'image2pipe', '-framerate', String(fps), '-c:v', 'png', '-i', '-',
            '-filter_complex', `[0:v]${pre}split[s0][s1];[s0]palettegen=max_colors=256:reserve_transparent=on:stats_mode=diff[p];[s1][p]paletteuse=dither=${dither}:alpha_threshold=128`,
            '-loop', '0', out,
          ];
        } else if (isApng) {
          args = [
            '-f', 'image2pipe', '-framerate', String(fps), '-c:v', 'png', '-i', '-',
            ...(vfChain.length ? ['-vf', vfChain.join(',')] : []),
            '-c:v', 'apng', '-plays', '0', out,
          ];
        } else if (isWebp) {
          args = [
            '-f', 'image2pipe', '-framerate', String(fps), '-c:v', 'png', '-i', '-',
            ...(vfChain.length ? ['-vf', vfChain.join(',')] : []),
            '-c:v', 'libwebp', '-lossless', '1', '-compression_level', '4', '-loop', '0', out,
          ];
        } else {
          if (outW % 2 !== 0 || outH % 2 !== 0) {
            vfChain.push(`scale=${outW + (outW % 2)}:${outH + (outH % 2)}:flags=${pixelMode ? 'neighbor' : 'lanczos'}`);
          }
          args = [
            '-f', 'image2pipe', '-framerate', String(fps * blur), '-c:v', lossless ? 'png' : 'mjpeg', '-i', '-',
            ...mixed.inputs,
            ...(vfChain.length ? ['-vf', vfChain.join(',')] : []),
            '-map', '0:v:0', ...mixed.maps,
            '-r', String(fps), '-c:v', 'libx264', '-profile:v', 'high', '-preset', 'slow', '-crf', pixelMode ? '14' : '17', '-tune', 'animation', '-pix_fmt', 'yuv420p',
            '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-movflags', '+faststart', out,
          ];
        }
        async function* captureRange(capture: typeof frameAt, start: number, count: number) {
          for (let n=start; n<start+count; n++) {
            for (const t of shutterTimes(plan, n)) {
              ctx.signal?.throwIfAborted();
              yield await capture(t,captureFmt);
            }
            if (n % Math.max(1,Math.round(frames/10)) === 0) ctx.progress?.(`frame ${n} of ${frames}\n`);
          }
        }
        let cacheNote = '';
        if (segmented) {
          // A shot key may version that shot's JSON data. Executable modules, styles,
          // shaders and binary assets always invalidate all affected frames.
          const keyed = input.cache !== false && await tab.evaluate(`typeof window.segmentKey === 'function'`);
          const deps = () => digest([...server.dependencies].filter(([url]) => !keyed || !url.endsWith('.json')).sort(([a],[b]) => a.localeCompare(b)));
          const initial = deps();
          const result = await renderSegments({ dir:temp!,cacheDir:path.join(scratchDir(ctx.cwd),'film-cache'),frames,...plan,workers:input.workers,
            cache:input.cache !== false,fingerprint:digest([initial,w,h,pixelMode,pixelScale,...(sound ? [audioEnvelope] : [])]),
            segmentKey:(a,b)=>keyed ? tab.evaluate(`window.segmentKey(${a},${b})`) : Promise.resolve(null),
            canCache:()=>initial === deps() && ![...server.warnings].some(x=>x.startsWith('Non-deterministic')),
            worker:async (consume,index)=>{
              const draw = (capture: typeof frameAt) => consume(async s => {
                await encode(['-f','image2pipe','-framerate',String(fps*blur),'-c:v', lossless?'png':'mjpeg','-i','-',
                  // A one-frame tail has no reorder delay. Keep DTS equal to PTS in every
                  // independent chunk so stream-copy concat cannot shift that last frame.
                  ...(vfChain.length ? ['-vf',vfChain.join(',')] : []),'-r',String(fps),'-c:v','libx264','-bf','0','-threads','2','-crf',pixelMode?'14':'17','-preset','slow','-tune','animation','-pix_fmt','yuv420p',
                  '-colorspace','bt709','-color_primaries','bt709','-color_trc','bt709',s.file],captureRange(capture,s.start,s.count),ctx.signal);
              });
              if (!index) return draw(frameAt);
              await browser.withPage(url,viewport,async other=>{ await initialize(other); await draw(frameCapture(other,warn)); });
            },
          });
          await encode(['-f','concat','-safe','1','-i',result.list,...mixed.inputs,'-map','0:v:0','-c:v','copy',...mixed.maps,'-movflags','+faststart',out],undefined,ctx.signal);
          cacheNote = ` Segment cache: ${result.hits}/${result.total} hits (lookup ${Math.round(result.lookupMs)} ms), ${result.workers} render workers.`;
        } else await encode(args,captureRange(frameAt,0,frames),ctx.signal);
        ctx.files.recordWrite(out);
        const dimLabel = pixelScale > 1 ? `${outW}x${outH} (native ${w}x${h} ×${pixelScale})` : `${w}x${h}`;
        const nextHint = isGif || isApng || isWebp ? ' Read or preview the output to verify transparency, loop seam, and pixel crispness.' : ' Now watch it with the cut list: the watch tool reads every frame for freezes, still shots, pops, steps and the hits.';
        return { content: `Rendered ${displayPath(ctx.cwd, out)}: ${frames} frames, ${dimLabel} at ${fps} fps${pixelMode ? ' (pixelated lossless)' : ''}${blur > 1 ? ` with ${blur} sub-frames of motion blur each` : ''}${sound && !isGif && !isApng && !isWebp ? `, with ${displayPath(ctx.cwd, sound)} under it` : ''}, in ${Math.round((Date.now() - started) / 1000)} s.${nextHint}${cacheNote}` };
    });
    let result: ToolOutput;
    try { result = await (browser.withFilmGL ? browser.withFilmGL(render) : render(browser)); }
    catch (e) { result = err(`Rendering ${shown} failed: ${(e as Error).message.slice(0,600)}`); }
    finally { server.close(); if (temp) fs.rmSync(temp,{recursive:true,force:true}); }
    if (server.warnings.size) result.content += `\nDiagnostics: ${[...server.warnings].join(' | ')}`;
    return result;
  },
};
