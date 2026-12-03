import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { BrowserSession, browserTool, findBrowser } from '../src/tools/browser';
import { paintTool } from '../src/tools/paint';
import { loadPaintEngine, loadPaintEngineForDoc } from '../src/tools/paint-engine';
import { buildTools, type ProfileContext } from '../src/tools/profiles';
import type { ToolContext } from '../src/tools/types';

const edit = buildTools('favilla', { role: 'main', shell: { kind: 'bash' } } as ProfileContext).find(b => b.spec.name === 'edit')!;
it('distinguishes deliberate deletions from missing replacements', () => {
  expect(edit.normalize({ path: 'f', oldString: 'a', newString: 'b' })).toMatchObject({ old: 'a', new: 'b' });
  const edits = [{ oldString: 'a', newString: 'b' }, { old: 'b', delete: true }, { old_string: 'c', new_string: null }, { old: 'd', remove: true }];
  expect(edit.normalize({ path: 'f', edits })).toMatchObject({ edits: ['b','','',''].map((v,i) => ({ old: 'abcd'[i], new: v })) });
  expect(() => edit.normalize({ path: 'f', edits: [edits[0], { old: 'b' }] })).toThrow(/edits\[1\].*pass new_string: "" to delete old_string/);
});

const cloth = `const pin = s.pins['wanderer.rHand'];
  const m = s.mannequin('wanderer');
  if (!pin || Math.hypot(pin[0]-m.rHand[0], pin[1]-m.rHand[1]) > 0.08) throw Error('cached hand drift');
  const cloth = s.drape({ top: [m.lShoulder,m.rShoulder], length: 53, folds: 5, wind: [6,1], color: '#ad421d' });
  if (cloth.folds.length !== 5 || cloth.bounds[3] < 45) throw Error('missing folds');
  s.sweep([m.rHand,[152,64],[178,40]], [[0,2],[0.5,6,1],[1,0]], {color:'#52648c',cap:'taper'});`;
const doc = { size: [200,200], paper: {type:'none'}, layers: [
  { name: 'masses', script: `const m = s.mannequin('wanderer',{ feet:[90,180], height:152, heads:5.2, yaw:30, twist:12, pose:'walk' }); m.volumes({color:'#819380'});` },
  { name: 'cloth', script: cloth },
] };
it('ships only the requested optional modules and saves at least 35% in UTF-8 bytes', () => {
  const text = JSON.stringify(doc), lean = loadPaintEngineForDoc(text);
  expect(Buffer.byteLength(lean)).toBeLessThanOrEqual(Buffer.byteLength(loadPaintEngine())*0.65);
  for (const name of ['cam3d','pixel','head','figure','rig','guides','creatures','print']) expect(lean).not.toContain(`===== ${name}.js =====`);
  for (const [word,name] of [['px','pixel'],['mesh3d','cam3d'],['horizon','guides'],['flock','creatures'],['bust','rig'],['gradeForUi','print']]) {
    expect(loadPaintEngineForDoc(word)).toContain(`===== ${name}.js =====`);
  }
  expect(loadPaintEngineForDoc('', { pixel: true })).toBe(loadPaintEngineForDoc('px'));
});

const exe = findBrowser();
describe.runIf(!!exe)('paint with a separate user tab', () => {
  let cwd: string, session: BrowserSession, ctx: ToolContext;
  beforeAll(async () => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(),'favilla-v30-'));
    vi.stubEnv('FAVILLA_HOME',path.join(cwd,'.home'));
    session = new BrowserSession(exe!,false);
    ctx = { cwd, scratchDir: cwd, turn:'v30', config:{ confine:true }, browser:()=>session, signal:new AbortController().signal,
      model:{ vision:false }, outputChars:16000, checkpoints:{capture:()=>{}}, files:{recordWrite:()=>{},checkEditable:()=>undefined} } as unknown as ToolContext;
    await session.start();
  }, 30_000);
  afterAll(() => { session?.close(); vi.unstubAllEnvs(); if (cwd) fs.rmSync(cwd,{recursive:true,force:true}); });

  it('restores the user tab, including animation frames, immediately after paint', async () => {
    const result = await paintTool.execute({ canvas:'small', doc:'size: [24,24]\nbackground: beige', observe:false },ctx);
    expect(result.isError,result.content).toBeFalsy();
    expect(await session.evaluate('document.visibilityState')).toBe('visible');
    const observed = await browserTool.execute({ url:'about:blank', actions:[{js:'document.visibilityState'},
      {js:`await Promise.race([new Promise(r=>requestAnimationFrame(()=>r('frame delivered'))),new Promise(r=>setTimeout(()=>r('timeout'),1500))])`}], observe:false },ctx);
    expect(observed.content).toMatch(/visible/); expect(observed.content).toContain('frame delivered');
  },30_000);

  it('gives local HTTP recovery advice for a real blocked file module', async () => {
    fs.writeFileSync(path.join(cwd,'mod.js'),'document.title="loaded"');
    fs.writeFileSync(path.join(cwd,'file.html'),'<script type="module" src="./mod.js"></script>');
    const page = await browserTool.execute({url:'file.html'},ctx);
    expect(page.content).toContain('Note: file:// pages block ES module imports');
    expect(page.content).toContain('127.0.0.1');
    const clean = await browserTool.execute({url:'about:blank'},ctx);
    expect(clean.content).not.toContain('Note: file://');
  },30_000);

  it('paints actual masses and cloth and rebinds the solved geometry on a cached layer', async () => {
    const first = await paintTool.execute({canvas:'study', doc:JSON.stringify(doc), observe:false},ctx);
    expect(first.isError,first.content).toBeFalsy(); expect(first.content).not.toContain('LAYER SCRIPT ERROR');
    expect(first.content).toContain('wanderer.rHand=');
    const next = await paintTool.execute({canvas:'study', layer:'cloth',mode:'replace', script:cloth.replace('53','62'),observe:false},ctx);
    expect(next.content).toContain('Reused 1/2'); expect(next.content).not.toContain('LAYER SCRIPT ERROR');
    const probe = await session.paint(`<script>${loadPaintEngineForDoc(JSON.stringify(doc))}</script>`, {width:32,height:32,skipShot:true,
      probe:`(async()=>{const r=await __paint(${JSON.stringify(doc)});const img=new Image(); img.src=r.png; await img.decode();
        const c=document.createElement('canvas');c.width=c.height=200;const g=c.getContext('2d');g.drawImage(img,0,0);
        const d=g.getImageData(0,0,200,200).data, counts=[0,0,0];for(let i=0;i<d.length;i+=4) if(d[i+3]>128){
          if(d[i+1]>d[i] && d[i+1]>d[i+2]) counts[0]++; if(d[i]>1.4*d[i+1]) counts[1]++; if(d[i+2]>1.2*d[i]) counts[2]++; } return counts;})()`});
    const [green,rust,blue] = probe.probe as number[];
    expect(green).toBeGreaterThan(300); expect(rust).toBeGreaterThan(400); expect(blue).toBeGreaterThan(80);
  },30_000);

  it('trims, fits and measures the fitted pixels in one analysis probe', async () => {
    const src = await paintTool.execute({canvas:'patch',out:'patch.png',doc:'size: [64,64]\nbackground: "#ff00ff"\nscript: s.ctx.fillRect(16,20,32,24)',observe:false},ctx);
    expect(src.isError,src.content).toBeFalsy();
    const spy = vi.spyOn(session,'paint');
    try {
      const cut = await paintTool.execute({cut:'patch.png',out:'cut.png',pixel:true,trim:true,size:[96,96],key:'#ff00ff',observe:false},ctx);
      expect(cut.content).toMatch(/Trimmed to 32×24.*Fitted into 96×96.*spans 96×72 at 0, 12/);
      expect(spy.mock.calls.filter(([,opts]) => opts.probe?.startsWith('window.__cutAnalyze('))).toHaveLength(1);
      expect(spy.mock.calls).toHaveLength(2);
    } finally { spy.mockRestore(); }
  },30_000);
});
