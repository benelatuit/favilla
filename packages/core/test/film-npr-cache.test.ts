import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BrowserSession, findBrowser } from '../src/tools/browser';
import { filmTool } from '../src/tools/film';
import { renderSegments, shutterTimes } from '../src/tools/film-render';
import { serveProject } from '../src/tools/film-server';
import { synthesizeSfx } from '../src/tools/film-sfx';

let dir: string, browser: BrowserSession;
const home = process.env.FAVILLA_HOME;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'film-npr-'));
  process.env.FAVILLA_HOME = path.join(dir, 'home');
  browser = new BrowserSession(findBrowser(process.env.TEST_CHROMIUM)!, false, { softwareGL: true });
});
afterEach(() => {
  browser.close();
  if (home) process.env.FAVILLA_HOME = home; else delete process.env.FAVILLA_HOME;
  fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5});
});

it('renders HDR sky reflections, cel materials and seekable ink in offline WebGL2', async () => {
  const entry = path.join(dir, 'scene.html');
  fs.writeFileSync(entry, '<head></head>');
  const server = await serveProject(dir, entry, null);
  const warnings: string[] = [];
  try {
    const result = await browser.withPage(server.base + '/scene.html', {width: 96, height: 64, warn: w => warnings.push(w)}, page => page.evaluate(`(async () => {
      const T = await import('three'), N = await import('@favilla/npr');
      const r = new T.WebGLRenderer({preserveDrawingBuffer:true}); r.setSize(96,64);
      const gl = r.getContext(), scene = new T.Scene(), cam = new T.OrthographicCamera(-1.5,1.5,1,-1,.1,10);
      cam.position.z = 3;
      const sphere = new T.Mesh(new T.SphereGeometry(.66,32,24),new T.MeshStandardMaterial({metalness:1,roughness:.15}));
      scene.add(sphere);
      const env = N.createSkyEnv(r,{scene,intensity:1.5}); r.render(scene,cam);
      const pixels = () => {const b=new Uint8Array(96*64*4); gl.readPixels(0,0,96,64,gl.RGBA,gl.UNSIGNED_BYTE,b); return b;};
      const center = (32*96+48)*4, metal = pixels()[center];
      scene.environment=null; r.render(scene,cam); const black=pixels()[center]; env.apply(scene);
      sphere.userData.keepMaterial=true;
      const old=new T.MeshPhongMaterial({color:'#dacca0',side:T.DoubleSide,transparent:true,opacity:.93});
      const panel=new T.Mesh(new T.BoxGeometry(.4,.6,.3),old); panel.position.x=.95; scene.add(panel);
      N.stylizeScene(scene); const converted=panel.material; N.stylizeScene(scene);
      const preserved=sphere.material.metalness===1 && converted!==old && converted===panel.material && converted.color.equals(old.color) && converted.opacity===.93 && converted.side===T.DoubleSide;
      sphere.material=N.toonMaterial({color:'#cccccc',rimStrength:0});
      const sun=new T.DirectionalLight(0xffffff,3); sun.position.set(1,2,3); scene.add(sun); scene.background=new T.Color('#cccccc');
      let clean, edge=0, isolated=0, deterministic=true; const chains=[];
      for (const preset of ['clean','anime','watercolor','cinematic']) {
        r.toneMapping=T.ACESFilmicToneMapping;
        const fx=N.createComposer(r,scene,cam,{preset,ink:{boil:.5}});
        fx.setSize(96,64); fx.composer.render(.25); const first=pixels(); fx.render(1.75); fx.renderAt(.25);
        const again=pixels(); deterministic &&= first.every((v,i)=>v===again[i]);
        const {render,output,ink,painterly,bloom}=fx.passes;
        chains.push(fx.composer.passes.map(p=>p===render?'r':p===output?'o':p===ink?'i':p===painterly?'p':p===bloom?'b':'?').join(''));
        if(fx.composer.readBuffer.texture.type!==T.HalfFloatType || fx.composer.writeBuffer.samples!==4 || r.toneMapping!==T.NoToneMapping) throw Error('incorrect HDR target');
        if(preset==='clean') clean=first;
        if(preset==='anime') {
          ink.enabled=false; fx.render(.25); const bare=pixels();
          for(let i=0;i<first.length;i+=4) {if(clean[i]-first[i]>32)edge++; if(bare[i]-first[i]>32)isolated++;}
        }
        fx.dispose();
      }
      // Transparent / alphaTest / ShaderMaterial cutout quads must not get opaque box outlines.
      const cardScene = new T.Scene(); cardScene.background = new T.Color('#ffffff');
      const card = new T.Mesh(new T.PlaneGeometry(1.2, 1.2), new T.ShaderMaterial({
        fragmentShader: 'void main(){ discard; }',
      }));
      cardScene.add(card);
      const cardFx = N.createComposer(r, cardScene, cam, { preset: 'anime', bloom: 0, brush: 0, halation: 0, grain: 0, samples: 0 });
      cardFx.render(0);
      const cardBuf = new Uint8Array(96 * 64 * 4);
      gl.readPixels(0, 0, 96, 64, gl.RGBA, gl.UNSIGNED_BYTE, cardBuf);
      let darkBoxPixels = 0;
      for (let i = 0; i < cardBuf.length; i += 4) if (cardBuf[i] < 200) darkBoxPixels++;
      cardFx.dispose();
      env.dispose(); r.dispose();
      return {webgl2:gl instanceof WebGL2RenderingContext,metal,black,preserved,deterministic,edge,isolated,darkBoxPixels,chains,
        times:[-.1,0,.082,1/12,.16,.25].map(t=>N.stepTime(t,12))};
    })()`)) as {metal: number; black: number; edge: number; isolated: number; darkBoxPixels: number};
    expect(warnings.filter(w => /shader|webgl.*error/i.test(w))).toEqual([]);
    expect(result).toMatchObject({webgl2:true, preserved:true, deterministic:true, darkBoxPixels:0, chains:['ro','ribpo','rpibo','rbpo'], times:[0,0,0,1/12,1/12,.25]});
    expect(result.metal - result.black).toBeGreaterThan(25);
    expect(result.edge).toBeGreaterThan(50);
    expect(result.isolated).toBeGreaterThan(50);
  } finally { server.close(); }
}, 60000);

it('keys blur and shutter independently and never acquires a worker on a complete hit', async () => {
  const worker = vi.fn(async (consume: Parameters<Parameters<typeof renderSegments>[0]['worker']>[0]) => consume(async s => { fs.writeFileSync(s.file, 'chunk'); }));
  let run = 0;
  const render = (blur: number, shutter?: number) => {
    const tmp = path.join(dir, String(++run)); fs.mkdirSync(tmp);
    return renderSegments({dir:tmp, cacheDir:path.join(dir,'cache'), cache:true, from:.25, fps:12, frames:49, blur, shutter,
      workers:2, fingerprint:'scene', segmentKey:async()=>null, canCache:()=>true, worker});
  };
  expect([...shutterTimes({from:.25, fps:12, blur:2},24)]).toEqual([2.25,2.25+.25/12]);
  expect(await render(2)).toMatchObject({hits:0, total:3, workers:2});
  worker.mockClear();
  expect(await render(2,.5)).toMatchObject({hits:3, workers:0});
  expect(worker).not.toHaveBeenCalled();
  expect((await render(1)).hits).toBe(0);
  expect((await render(2,1)).hits).toBe(0);
});

it('box-averages blurred segments and remuxes changed Foley and voice without a render tab', async () => {
  fs.writeFileSync(path.join(dir,'scene.html'), `<body><script>window.duration=49/12;window.seek=t=>{document.body.style.background=Math.round(t*48)%4?'white':'black'};</script>`);
  const ctx = {cwd:dir, model:{}, browser:()=>browser, checkpoints:{capture(){}}, files:{recordWrite(){}}} as never;
  const film = (warm: boolean) => filmTool.execute({page:'scene.html', out:warm?'warm.mp4':'cold.mp4', fps:12, size:[80,64], workers:2, blur:2,
    ...(warm?{voice:'voice.wav'}:{}), sfx:[{at:0,type:warm?'click':'boom'}]},ctx);
  const pages = vi.spyOn(browser,'withPage');
  expect((await film(false)).content).toContain('0/3 hits');
  expect(pages.mock.calls.length).toBe(2);
  fs.writeFileSync(path.join(dir,'voice.wav'),synthesizeSfx([{at:0,type:'shimmer'}],.3));
  pages.mockClear();
  const start=performance.now(), warm=await film(true), elapsed=performance.now()-start;
  expect(warm.content).toContain('3/3 hits');
  expect(warm.content).toContain('0 render workers');
  expect(pages.mock.calls.length).toBe(1); // Live duration/events/segment keys only, no worker tab.
  expect(elapsed).toBeLessThan(2000);
  const ff = (file: string, args: string[]) => {
    const r=spawnSync('ffmpeg',['-v','error','-i',path.join(dir,file),...args,'-']);
    expect(r.status,r.stderr.toString()).toBe(0); return r.stdout;
  };
  const stream=(file:string,kind:string)=>ff(file,['-map',`0:${kind}:0`,'-c','copy','-f','hash']).toString();
  expect(stream('warm.mp4','v')).toBe(stream('cold.mp4','v'));
  expect(stream('warm.mp4','a')).not.toBe(stream('cold.mp4','a'));
  const gray=ff('warm.mp4',['-map','0:v','-vf','scale=1:1','-pix_fmt','gray','-f','rawvideo']);
  expect(gray.length).toBe(49);
  expect(Math.min(...gray)).toBeGreaterThan(117);
  expect(Math.max(...gray)).toBeLessThan(139);
}, 90000);

it('renders deterministic 2.5D painted cards with lit masks and planar puddle reflections', async () => {
  const entry = path.join(dir, 'mirror.html');
  fs.writeFileSync(entry, '<head></head>');
  const server = await serveProject(dir, entry, null);
  const warnings: string[] = [];
  try {
    const res = await browser.withPage(server.base + '/mirror.html', { width: 96, height: 64, warn: w => warnings.push(w) }, page => page.evaluate(`(async () => {
      const T = await import('three'), N = await import('@favilla/npr');
      const r = new T.WebGLRenderer({ preserveDrawingBuffer: true }); r.setSize(96, 64);
      const gl = r.getContext(), scene = new T.Scene();
      scene.background = new T.Color('#141828');
      const cam = new T.PerspectiveCamera(50, 96 / 64, 0.1, 80);
      cam.position.set(0, 1.4, 5.2); cam.lookAt(0, 0.6, 0);
      const makePlate = (fill) => {
        const c = document.createElement('canvas'); c.width = 64; c.height = 64;
        const x = c.getContext('2d'); x.fillStyle = fill; x.fillRect(14, 4, 36, 58); return c;
      };
      const card = N.createPaintedCard(makePlate('#e86842'), {
        litMap: makePlate('#ffd888'), litIntensity: 0.9, sway: 0.15, height: 2.6, position: [0, 0, 0],
      });
      scene.add(card);
      const mirror = N.createPlanarMirror(r, scene, cam, { y: 0, mode: 'water', ripples: 0.2, reflectivity: 0.95 });
      const fx = N.createComposer(r, scene, cam, { preset: 'anime', bloom: 0.2, samples: 0 });
      const read = () => { const b = new Uint8Array(96 * 64 * 4); gl.readPixels(0, 0, 96, 64, gl.RGBA, gl.UNSIGNED_BYTE, b); return b; };
      fx.render(0.4); const a = read();
      fx.render(1.9);
      fx.render(0.4); const b = read();
      const deterministic = a.every((v, i) => v === b[i]);
      let reflRed = 0;
      for (let y = 4; y < 22; y++) for (let x = 36; x < 60; x++) reflRed = Math.max(reflRed, a[(y * 96 + x) * 4]);
      const m1 = N.machinedMaterial('geneva', { size: 64 }), m2 = N.machinedMaterial('geneva', { size: 64 });
      const sMat = N.surfaceMaterial((u, v) => ({ h: Math.sin(u * 12) * 0.2, rough: 0.6 + 0.2 * v, ax: 1, ay: 0 }), { size: 64, anisotropy: 0.5, cacheKey: 'test-surf' });
      const machinedOk = m1.normalMap === m2.normalMap && Boolean(sMat.normalMap && sMat.anisotropyMap) && sMat.userData.keepMaterial === true;
      mirror.dispose(); fx.dispose(); m1.dispose(); m2.dispose(); sMat.dispose(); r.dispose();
      return { deterministic, reflRed, machinedOk };
    })()`)) as { deterministic: boolean; reflRed: number; machinedOk: boolean };
    expect(warnings.filter(w => /shader|webgl.*error/i.test(w))).toEqual([]);
    expect(res.deterministic).toBe(true);
    expect(res.machinedOk).toBe(true);
    expect(res.reflRed).toBeGreaterThan(80);
  } finally { server.close(); }
}, 60000);

it('serves @favilla/cel tapered Bezier G-pen, plumes, warped quads and 2D rim-lit compositing deterministically', async () => {
  const entry = path.join(dir, 'cel.html');
  fs.writeFileSync(entry, '<head></head>');
  const server = await serveProject(dir, entry, null);
  try {
    const res = await browser.withPage(server.base + '/cel.html', { width: 120, height: 80 }, page => page.evaluate(`(async () => {
      const C = await import('@favilla/cel');
      const pts = C.sampleBezier('M 10 40 C 30 12, 60 12, 84 38 q 12 10 20 -4 z', 16);
      const fr = C.frenetFrames(pts);
      const out = document.createElement('canvas'); out.width = 120; out.height = 80;
      const ctx = out.getContext('2d');
      const stage = C.createStage2D(120, 80), hero = stage.layer();
      const drawAt = (t) => {
        ctx.fillStyle = '#181426'; ctx.fillRect(0, 0, 120, 80);
        hero.clear();
        const tp = C.stepTime(t, 12);
        C.limb(hero.ctx, 'M 32 58 Q 52 44 76 46', 14, 9, '#f2d3c4', '#2a1830', 1.4);
        C.plume(hero.ctx, 'M 34 42 C 52 20, 82 22, 102 38', 18, {
          fill: '#f7efe6', mid: '#d8bfd0', tip: '#8f79a2',
          wave: u => Math.sin(tp * 4 + u * 3) * 3 * u,
        });
        C.ink(hero.ctx, 'M 40 36 Q 58 30 72 35', 2.6, '#24152b');
        C.warpQuad(hero.ctx, [[18, 48], [40, 46], [44, 68], [14, 70]], { curl: 4, fill: '#40567a' }, ({ ctx: g, at }) => {
          g.strokeStyle = '#e8c488'; g.beginPath(); g.moveTo(...at(0, 0.5)); g.lineTo(...at(1, 0.5)); g.stroke();
        });
        const [jx, jy, ex, ey] = C.solveIK(20, 30, 56, 42, 22, 20, 1);
        const chain = C.solveVerletChain(ex, ey, [6, 6, 6], t);
        C.taperStroke(hero.ctx, [[20, 30], [jx, jy], ...chain], 4, '#231c18');
        stage.rimLight(hero, { dx: 4, dy: 2, color: '#ffd49a', alpha: 0.9 });
        stage.castShadow(ctx, hero, { baseY: 72, alpha: 0.45 });
        stage.camera(ctx, { x: 60 + t * 6, y: 40, zoom: 1.06, parallax: 1 }, (g) => {
          stage.halo(g, hero, { alpha: 0.3, blur: 6 });
          stage.put(g, hero);
        });
        return Array.from(ctx.getImageData(0, 0, 120, 80).data);
      };
      const a = drawAt(0.25);
      drawAt(1.65);
      const b = drawAt(0.25);
      const deterministic = a.every((v, i) => v === b[i]);
      let brightPixels = 0;
      for (let i = 0; i < a.length; i += 4) if (a[i] > 180 && a[i + 1] > 150) brightPixels++;
      return { ptsCount: pts.length, framesOk: fr.length === pts.length && fr[5].total > 60, deterministic, brightPixels };
    })()`)) as { ptsCount: number; framesOk: boolean; deterministic: boolean; brightPixels: number };
    expect(res.ptsCount).toBeGreaterThan(24);
    expect(res.framesOk).toBe(true);
    expect(res.deterministic).toBe(true);
    expect(res.brightPixels).toBeGreaterThan(60);
  } finally { server.close(); }
}, 60000);

