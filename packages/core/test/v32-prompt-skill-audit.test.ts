import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { promptAsset } from '../src/prompt/system';
import { stubSpec } from '../src/agent/turn-policy';
import { buildTools } from '../src/tools/profiles';
import { detectShell } from '../src/tools/shell';
import { BrowserSession, findBrowser } from '../src/tools/browser';

const ASSETS = path.resolve(__dirname, '../assets');
const shell = detectShell();

describe('v32 prompt, tool schema & skill audit invariants', () => {
  it('resolves s.at(name) across cached paint layers alongside s.pin(name)', async () => {
    const bindings = buildTools('favilla', {
      shell,
      cwd: process.cwd(),
      timeoutMs: 30_000,
      role: 'main',
      vision: true,
      search: 'off',
      screenshot: true,
    });
    const paint = bindings.find((b) => b.spec.name === 'paint')!;
    expect(paint).toBeDefined();

    // Verify restore: "clean" normalizes cleanly instead of dropping to undefined
    expect(paint.normalize({ canvas: 'c1', restore: 'clean' })).toMatchObject({ restore: 'clean' });
    expect(paint.normalize({ canvas: 'c1', restore: 'best' })).toMatchObject({ restore: 'best' });

    const exe = findBrowser();
    if (!exe) return;
    const tmpDir = fs.mkdtempSync(path.join(process.env.TMP || process.cwd(), 'v32-pin-at-'));
    const prevHome = process.env.FAVILLA_HOME;
    process.env.FAVILLA_HOME = path.join(tmpDir, '.home');
    fs.mkdirSync(process.env.FAVILLA_HOME, { recursive: true });
    const browser = new BrowserSession(exe, false);
    await browser.start();
    const tmpOut = path.join(tmpDir, 'out.png');
    try {
      const res = await paint.def.execute(
        {
          canvas: `v32-${Date.now()}`,
          out: tmpOut,
          observe: false,
          doc: JSON.stringify({
            size: [320, 240],
            layers: [
              {
                name: 'rig',
                script: `
                  s.pin('beacon', [96, 64]);
                  s.mannequin('hero', { feet: [160, 210], height: 130, pose: 'stand' });
                `,
              },
              {
                name: 'prop',
                script: `
                  const b = s.at('beacon');
                  const rh = s.at('hero.rHand');
                  if (!b || b[0] !== 96 || b[1] !== 64) throw new Error('s.at(beacon) failed');
                  if (!rh || !Number.isFinite(rh[0])) throw new Error('s.at(hero.rHand) failed');
                  s.fill({ circle: [rh[0], rh[1], 8] }, { color: '#e26a3c' });
                `,
              },
            ],
          }),
        },
        {
          cwd: tmpDir,
          turn: 't1',
          model: { vision: true },
          browser: () => browser,
          checkpoints: { capture: () => {} },
          files: { recordWrite: () => {}, checkEditable: () => undefined },
        } as never,
      );
      expect(res.isError, String(res.content)).toBeFalsy();
      expect(String(res.content)).not.toContain('LAYER SCRIPT ERROR');
      expect(fs.existsSync(tmpOut)).toBe(true);
    } finally {
      browser.close();
      if (prevHome === undefined) delete process.env.FAVILLA_HOME;
      else process.env.FAVILLA_HOME = prevHome;
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {}
    }
  }, 30_000);

  it('removes git commit contradiction from checkpoint and aligns v30/v31 tool & stub specs', () => {
    const base = promptAsset('base');
    expect(base).toContain('Never commit');

    for (const profile of ['favilla', 'codex', 'claude'] as const) {
      const bindings = buildTools(profile, {
        shell,
        cwd: process.cwd(),
        timeoutMs: 5_000,
        role: 'main',
        vision: true,
        search: 'off',
        screenshot: true,
        skills: true,
      });
      const cp = bindings.find((b) => b.spec.name === 'checkpoint');
      expect(cp?.spec.description).not.toContain('Keep making commits');

      const paint = bindings.find((b) => b.spec.name === 'paint');
      expect(paint?.spec.description).toContain('s.mannequin');
      expect(paint?.spec.description).toContain('s.gradeForUi');

      const film = bindings.find((b) => b.spec.name === 'film');
      expect(film?.spec.description).toContain('m.stage3D');
      expect(film?.spec.description).toContain('m.compositor');
      expect(film?.spec.description).toContain('m.audio(t)');

      const watch = bindings.find((b) => b.spec.name === 'watch');
      expect(watch?.spec.description).toContain('recycled shot compositions');
    }

    const fav = buildTools('favilla', {
      shell,
      cwd: process.cwd(),
      timeoutMs: 5_000,
      role: 'main',
      vision: true,
      search: 'off',
      screenshot: true,
    });
    expect(fav.find((b) => b.spec.name === 'read')?.spec.description).toContain('audio/MIDI');
    expect(fav.find((b) => b.spec.name === 'search')?.spec.description).toContain('1-hop callers');
    expect(stubSpec(fav.find((b) => b.spec.name === 'film')!.spec).description).toContain('MotionKit');
  });

  it('fixes shell heredoc redirection wording and keeps slimmed prompts & modular skills compact', () => {
    for (const name of ['tools-favilla', 'tools-codex', 'tools-claude'] as const) {
      const txt = promptAsset(name);
      expect(txt).not.toMatch(/or (?:shell )?redirection/);
      expect(txt).toContain('>` writes');
    }

    expect(Buffer.byteLength(promptAsset('design'), 'utf8')).toBeLessThan(4500);
    expect(Buffer.byteLength(promptAsset('visual-art'), 'utf8')).toBeLessThan(4000);
    expect(Buffer.byteLength(promptAsset('engineering'), 'utf8')).toBeLessThan(900);

    const motionSkill = fs.readFileSync(path.join(ASSETS, 'skills/motion/SKILL.md'), 'utf8');
    const motionRef = fs.readFileSync(path.join(ASSETS, 'skills/motion/refs/cinema-kit.md'), 'utf8');
    const musicSkill = fs.readFileSync(path.join(ASSETS, 'skills/music/SKILL.md'), 'utf8');

    expect(Buffer.byteLength(motionSkill, 'utf8')).toBeLessThan(9500);
    expect(motionSkill).not.toContain('3D renders cannot be faked');
    expect(motionRef).toContain('m.stage3D');
    expect(motionRef).toContain('m.compositor');
    expect(Buffer.byteLength(musicSkill, 'utf8')).toBeLessThan(10000);
  });
});
