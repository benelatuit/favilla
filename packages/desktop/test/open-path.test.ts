import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { openable, openFailed, pictureToSave, savable, showable } from '../src/open-path';

// What the desktop app hands to the system when the page asks it to open a file, show it in its folder or save a
// picture. Only the checks run here: nothing is opened, shown or saved.
const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'favilla-open-'));
fs.writeFileSync(path.join(dir, 'build.zip'), 'zip');
fs.writeFileSync(path.join(dir, 'setup.exe'), 'exe');
fs.writeFileSync(path.join(dir, 'tool.js'), 'js');
fs.mkdirSync(path.join(dir, 'out'));
fs.mkdirSync(path.join(dir, 'bin.exe'));
const windows = process.platform === 'win32';

afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('opening a file with the program the system has for it', () => {
  it('opens a file or folder that is there and does not run', async () => {
    expect(await openable(path.join(dir, 'build.zip'))).toEqual({ path: path.join(dir, 'build.zip') });
    expect(await openable(path.join(dir, 'out'))).toEqual({ path: path.join(dir, 'out') });
  });

  it('never opens a file the system would run, however its name is written', async () => {
    for (const name of ['setup.exe', 'tool.js', 'bin.exe', ...(windows ? ['setup.exe.', 'SETUP.EXE', 'setup.exe  '] : [])]) {
      expect(await openable(path.join(dir, name)), name).toEqual({ refused: 'A file that runs is not opened' });
    }
  });

  it('opens nothing through a link to a file that runs', async (ctx) => {
    try {
      fs.symlinkSync(path.join(dir, 'setup.exe'), path.join(dir, 'harmless.txt'), 'file');
    } catch {
      ctx.skip(); // Windows makes file links only for an administrator or in developer mode.
    }
    expect(await openable(path.join(dir, 'harmless.txt'))).toEqual({ refused: 'A file that runs is not opened' });
  });

  it('refuses what is not an absolute path, or not there', async () => {
    for (const asked of [undefined, 42, '', 'build.zip', './build.zip']) expect(await openable(asked)).toEqual({ refused: 'Not an absolute path' });
    expect(await openable(path.join(dir, 'missing.zip'))).toEqual({ refused: 'No such file' });
  });

  it.runIf(windows)('refuses another computer, a device and a named stream, for opening and for showing', async () => {
    for (const asked of [String.raw`\\127.0.0.1\c$\build.zip`, '//127.0.0.1/c$/build.zip', String.raw`\\?\C:\build.zip`, path.join(dir, 'nul.zip'), path.join(dir, 'build.zip:hidden')]) {
      expect(await openable(asked), asked).toEqual({ refused: 'Not a path the app opens' });
      expect(await showable(asked), asked).toEqual({ refused: 'Not a path the app opens' });
    }
  });

  it.runIf(windows)('goes through no link to another computer', async (ctx) => {
    try {
      fs.symlinkSync(String.raw`\\127.0.0.1\favilla-fixture-share`, path.join(dir, 'remote'), 'dir');
    } catch {
      ctx.skip();
    }
    expect(await openable(path.join(dir, 'remote', 'build.zip'))).toEqual({ refused: 'Not a path the app opens' });
    expect(await showable(path.join(dir, 'remote', 'build.zip'))).toEqual({ refused: 'Not a path the app opens' });
  });
});

describe('showing a file in its folder', () => {
  it('shows any file on this computer, one that runs too, since showing runs nothing', async () => {
    expect(await showable(path.join(dir, 'setup.exe'))).toEqual({ path: path.join(dir, 'setup.exe') });
    expect(await showable(path.join(dir, 'out'))).toEqual({ path: path.join(dir, 'out') });
    expect(await showable('build.zip')).toEqual({ refused: 'Not an absolute path' });
  });

  // 2026-11-18: a tool row for a file the session had read, since deleted, showed the system's own English message.
  it('says a file that is gone is gone, in words the page translates', async () => {
    expect(await showable(path.join(dir, 'missing.zip'))).toEqual({ refused: 'No such file' });
    expect(await openable(path.join(dir, 'missing.zip'))).toEqual({ refused: 'No such file' });
    expect(openFailed('Failed to open path')).toBe('Could not open');
    expect(openFailed('')).toBe('');
  });
});

describe('saving a picture of a session where the person picks', () => {
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
  const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]);
  const webp = Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);

  it('takes bytes that are a picture, and names them by what they are', () => {
    expect(pictureToSave('img-08.png', png)).toEqual({ name: 'img-08.png', ext: 'png', kind: 'PNG', bytes: png });
    expect(pictureToSave('img-03.png', jpeg)).toMatchObject({ name: 'img-03.jpg', ext: 'jpg' });
    expect(pictureToSave('img-11 [0, 0, 640, 480]', webp)).toMatchObject({ name: 'img-11 [0, 0, 640, 480].webp', ext: 'webp' });
  });

  it('starts the dialog on a name alone, never a folder, a reserved character or a file that would run', () => {
    expect(pictureToSave(String.raw`..\..\Startup\run.exe`, png)).toMatchObject({ name: 'run.png' });
    expect(pictureToSave('../../.bashrc', png)).toMatchObject({ name: 'picture.png' });
    expect(pictureToSave('a:b*c?.png', png)).toMatchObject({ name: 'a-b-c-.png' });
    expect(pictureToSave(undefined, png)).toMatchObject({ name: 'picture.png' });
  });

  it('refuses what is not a picture', () => {
    for (const bytes of [undefined, 'text', new Uint8Array(), Uint8Array.from([0x4d, 0x5a, 0x90, 0])]) expect(pictureToSave('img-01.png', bytes)).toEqual({ refused: 'Not a picture' });
    expect(pictureToSave('img-01.png', [...png])).toEqual({ refused: 'Not a picture' });
  });

  it('writes only where a file would not run, whatever name was typed', () => {
    expect(savable(path.join(dir, 'img-08.png'))).toEqual({ path: path.join(dir, 'img-08.png') });
    for (const name of ['img-08.exe', 'img-08.png.cmd', 'img-08.js']) expect(savable(path.join(dir, name)), name).toEqual({ refused: 'A file that runs is not saved' });
    expect(savable('img-08.png')).toEqual({ refused: 'Not an absolute path' });
  });

  it.runIf(windows)('writes to no share, device or stream', () => {
    for (const asked of [String.raw`\\127.0.0.1\c$\img.png`, path.join(dir, 'nul.png'), path.join(dir, 'img.png:hidden')]) {
      expect(savable(asked), asked).toEqual({ refused: 'Not a place the app saves to' });
    }
  });
});
