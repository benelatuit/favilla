import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { arrange } from '../src/music/arrange';
import { parseScore } from '../src/music/score';
import { BrowserSession, findBrowser } from '../src/tools/browser';
import { paintTool } from '../src/tools/paint';
import type { ToolContext } from '../src/tools/types';

const chrome = findBrowser();

describe.skipIf(!chrome)('v15 kinematic rig anatomy & anti-stop-time divergence', () => {
  let browser: BrowserSession;
  let dir: string;
  let scratch: string;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fav-v15-media-'));
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'fav-v15-scratch-'));
    browser = new BrowserSession(chrome!, false);
    await browser.start();
  }, 30_000);

  afterAll(async () => {
    await browser?.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  });

  function makeCtx(vision = true): ToolContext {
    return {
      cwd: dir,
      scratchDir: scratch,
      turn: 't-v15',
      browser: () => browser,
      model: { vision } as ToolContext['model'],
      checkpoints: { capture: () => {} } as unknown as ToolContext['checkpoints'],
      files: { recordWrite: () => {}, checkEditable: () => undefined } as unknown as ToolContext['files'],
    } as unknown as ToolContext;
  }

  it('solves proportional multi-layer s.rig across cached layers and flags out-of-scale anatomy', async () => {
    const ctx = makeCtx(true);
    const out1 = path.join(dir, 'rig-pass1.png');
    const out2 = path.join(dir, 'rig-pass2.png');

    const res1 = await paintTool.execute(
      {
        canvas: 'rig_straddle',
        out: out1,
        observe: false,
        doc: [
          'size: [960, 640]',
          'layers:',
          '  - name: bg',
          '    script: |',
          '      s.fill([[0,0],[960,0],[960,640],[0,640]], { color: "#1d2744", to: "#3d4f7c", dir: 90 });',
          '  - name: hero_far',
          '    script: |',
          '      const rig = s.rig("hero", {',
          '        pose: "straddle",',
          '        seat: [450, 360],',
          '        height: 390,',
          '        yaw: 24,',
          '        lean: 14,',
          '        lHand: [545, 285],',
          '        rHand: [480, 330],',
          '        skin: "#fde3d3",',
          '        outfit: {',
          '          cardigan: { color: "#d89c38", inner: "#f6f2ea" },',
          '          collar: { kind: "sailor", color: "#222e54", trim: "#f6f2ea", tie: "#b5333f" },',
          '          skirt: { kind: "pleated", color: "#222e54", wind: -0.35 },',
          '          socks: { color: "#f4efe6", stripes: 2, trim: "#222e54", height: "knee" },',
          '          shoes: { kind: "loafer", color: "#4e2d28" },',
          '        },',
          '        head: {',
          '          hair: { color: "#d5cae8", shadow: "#8b7fb0", style: "braid", bangs: "swept_parted", tie: "#b5333f" },',
          '          glasses: "round",',
          '          eyes: { color: "#7465b5", expr: "smile" },',
          '        },',
          '      });',
          '      rig.drawFar({ farArm: { handPose: "fret" } });',
          '  - name: prop_mount',
          '    script: |',
          '      const rig = s.rig("hero");',
          '      s.stroke([rig.pelvis, rig.lHand], { width: 14, color: "#9e2a2b" });',
          '  - name: hero_near',
          '    script: |',
          '      const rig = s.rig("hero");',
          '      rig.drawNear({ nearArm: { handPose: "strum" } });',
        ].join('\n'),
      },
      ctx,
    );

    expect(res1.isError).toBeFalsy();
    expect(res1.content).toContain('Pins:');
    expect(res1.content).toContain('hero.lHand=');
    expect(res1.content).toContain('hero.pelvis=');
    expect(res1.content).not.toContain('Anatomy note:');

    const res2 = await paintTool.execute(
      {
        canvas: 'rig_straddle',
        layer: 'hero_near',
        mode: 'replace',
        out: out2,
        observe: false,
        script: [
          'const rig = s.rig("hero");',
          'rig.drawNear({ nearArm: { handPose: "pinch" } });',
          's.hand({ at: [120, 120], size: 64, side: "right", pose: "grip" });',
        ].join('\n'),
      },
      ctx,
    );

    expect(res2.isError).toBeFalsy();
    expect(res2.content).toContain('Reused 3/4 unchanged layers.');
    expect(res2.content).toContain('Anatomy note:');
  }, 60_000);

  it('flags repeated stop-time N.C. pauses while allowing unbroken legato phrase holds without false breathless nags', () => {
    const repeatedStops = parseScore(
      [
        'cue: stop-time-tic',
        'key: E minor',
        'meter: 4/4',
        'tempo: 150',
        'parts:',
        '  tune: violin',
        '  bass: { instrument: cello, ostinato: octave }',
        '  pulse: { instrument: spiccato, ostinato: gallop, unit: 0.5 }',
        '  pad: { instrument: strings, pad: true, open: true }',
        'chords: |',
        '  Em | C | D | Bm | Em | C | Am | N.C. |',
        '  Em | C | G | D | Em | C | B7 | N.C. |',
        '  C | D | Bm | Em | Am | B7 | Em | Em |',
        'tune: |',
        '  E5:1 G5:1 B5:2 | G5:1 F#5:1 E5:2 | F#5:1 A5:1 D6:2 | B5:2 F#5:2 |',
        '  E5:1 G5:1 B5:2 | C6:1 B5:1 G5:2 | A5:1 G5:1 F#5:2 | r:3 B4:.5 E5:.5 |',
        '  G5:1 A5:1 B5:2 | C6:1 B5:1 G5:2 | B5:1 A5:1 G5:2 | F#5:2 D5:2 |',
        '  E5:1 G5:1 B5:2 | C6:1 B5:1 A5:2 | B5:2 F#5:2 | r:3 B4:.5 E5:.5 |',
        '  E5:1 F#5:1 G5:2 | F#5:1 G5:1 A5:2 | B5:1 A5:1 F#5:2 | G5:2 E5:2 |',
        '  C5:1 D5:1 E5:2 | F#5:1 G5:1 B5:2 | E5:4 | E5:4 |',
      ].join('\n'),
    );
    const stopArr = arrange(repeatedStops);
    const stopEar = stopArr.report.ear.join(' ');
    expect(stopEar).toContain('Repeated stop-time pauses (bars 8, 16)');

    const continuousLegato = parseScore(
      [
        'cue: continuous-flow',
        'key: D minor',
        'meter: 4/4',
        'tempo: 132',
        'parts:',
        '  tune: oboe',
        '  counter: { instrument: cello, bars: "9-16" }',
        '  arp: { instrument: harp, arp: updown, rate: 8, open: true }',
        '  bass: { instrument: bassoon, bass: walking, bars: "5-16" }',
        'chords: |',
        '  Dm | Gm7 | A7 | Dm | Bbmaj7 | Gm7 | Asus4 A7 | Dm C/E |',
        '  Fmaj7 | C/E | Dm7 | Bbmaj7 | Gm7 | C7 | Asus4 A7 | Dm |',
        'tune: |',
        '  A4:.5 Bb4:.5 A4:1 D5:2 | G5:.5 F5:.5 E5:1 D5:1.5 A4:.5~ | ~:2 C#5:1 E5:1 | D5:.5 E5:.5 F5:1 A5:2 |',
        '  F5:.5 E5:.5 D5:1 Bb4:2 | G4:.5 A4:.5 Bb4:1 D5:2 | E5:.5 F5:.5 E5:1 C#5:2 | D5:2.5 E5:.5 F5:.5 G5:.5 |',
        '  A5:.5 G5:.5 F5:1 C5:2 | G5:.5 F5:.5 E5:1 C5:2 | F5:.5 E5:.5 D5:1 A4:2 | D5:.5 C5:.5 Bb4:1 F4:2 |',
        '  Bb4:.5 C5:.5 D5:1 G5:2 | E5:.5 F5:.5 G5:1 C5:2 | A4:.5 D5:.5 E5:1 C#5:2 | D5:4 |',
        'counter: |',
        '  r:4 | r:4 | r:4 | r:4 | r:4 | r:4 | r:4 | r:4 |',
        '  F3:2 A3:2 | G3:2 C4:2 | A3:2 F3:2 | D3:2 F3:2 |',
        '  G3:2 Bb3:2 | E3:2 G3:2 | A3:2 G3:2 | F3:4 |',
      ].join('\n'),
    );
    const flowArr = arrange(continuousLegato);
    const flowEar = flowArr.report.ear.join(' ');
    expect(flowEar).not.toContain('Breathless phrasing');
    expect(flowEar).not.toContain('Repeated stop-time pauses');
  });
});
