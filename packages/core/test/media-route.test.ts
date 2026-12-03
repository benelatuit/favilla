import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

// A picture, a video, a sound or a PDF an answer names opens in the page's media view, read through /api/media: under
// the rule the phone reads files by, from every window, in the ranges a player asks for. Every file here is made up.
const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'favilla-media-'));
process.env.FAVILLA_HOME = home;
const project = path.join(home, 'project');
const outside = path.join(home, 'other');
for (const dir of ['media', 'art', 'docs', 'dist']) fs.mkdirSync(path.join(project, dir), { recursive: true });
fs.mkdirSync(outside);
fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ model: 'fake/m1', providers: { fake: { api: 'openai-chat', baseUrl: 'http://127.0.0.1:9/v1', auth: 'none', local: true, models: { m1: { contextWindow: 32000 } } } } }));
// Bytes that say where they are: byte i is i mod 251, so any slice is known without the file.
const clip = Buffer.from(Array.from({ length: 300_000 }, (_, i) => i % 251));
fs.writeFileSync(path.join(project, 'media', 'clip.webm'), clip);
fs.writeFileSync(path.join(project, 'media', 'tone.wav'), clip.subarray(0, 4000));
fs.writeFileSync(path.join(project, 'art', 'mark.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
fs.writeFileSync(path.join(project, 'docs', 'spec.pdf'), '%PDF-1.4\n%fixture\n');
fs.writeFileSync(path.join(project, 'dist', 'build.zip'), clip.subarray(0, 1234));
fs.writeFileSync(path.join(project, 'dist', 'setup.exe'), clip.subarray(0, 99));
fs.writeFileSync(path.join(outside, 'clip.webm'), clip.subarray(0, 500));

const { createRuntime } = await import('../src/runtime');
const { startServer, byteRange } = await import('../src/server/server');
const { scratchDir } = await import('../src/prompt/system');
const { refusedPath, runsWhenOpened, mediaOf } = await import('../src/util/file-kinds');
let rt: ReturnType<typeof createRuntime>;
let server: Awaited<ReturnType<typeof startServer>>;
let session = '';
const windows = process.platform === 'win32';

type Stat = { path: string; relative: string; kind: string; type: string; size: number; modified: number; opens: boolean; others: number };
const statOf = async (res: Response) => (await res.json()) as Stat;

/** Ask the media route, as the app's window (no device) or as the phone. */
const media = (file: string, o: { headers?: Record<string, string>; phone?: boolean; stat?: boolean; id?: string; route?: string } = {}) =>
  fetch(new URL(`/api/${o.route ?? 'media'}?${new URLSearchParams({ session: o.id ?? session, path: file, ...(o.stat ? { stat: '' } : {}) })}`, server.url), {
    headers: { Authorization: 'Bearer t', ...(o.phone ? { 'X-Favilla-Device': 'fixture' } : {}), ...o.headers },
  });
const say = (text: string) => rt.live.get(session)!.messages.push({ id: `m${Math.random()}`, role: 'assistant', time: 1, parts: [{ type: 'text', text }] });

beforeAll(async () => {
  rt = createRuntime(project, { interactive: true });
  server = await startServer({ runtime: rt, token: 't' });
  session = (await rt.start({ cwd: project, model: 'fake/m1' })).id;
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await server.close();
  rt.dispose();
  await fs.promises.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('ranges', () => {
  it('reads the range a player asks for', () => {
    expect(byteRange(undefined, 1000)).toBe('whole');
    expect(byteRange('bytes=0-99', 1000)).toEqual([0, 99]);
    expect(byteRange('bytes=900-', 1000)).toEqual([900, 999]);
    expect(byteRange('bytes=990-2000', 1000)).toEqual([990, 999]);
    expect(byteRange('bytes=-100', 1000)).toEqual([900, 999]);
    expect(byteRange('bytes=-5000', 1000)).toEqual([0, 999]);
    // Written wrong, or several at once: the whole file, as a server may answer.
    expect(byteRange('bytes=5-2', 1000)).toBe('whole');
    expect(byteRange('bytes=0-1,5-9', 1000)).toBe('whole');
    expect(byteRange('items=0-9', 1000)).toBe('whole');
    // Past the end, or the last none.
    expect(byteRange('bytes=1000-', 1000)).toBe('none');
    expect(byteRange('bytes=-0', 1000)).toBe('none');
    expect(byteRange('bytes=0-', 0)).toBe('none');
  });

  it('sends the whole file, a range of it, its end, or says the range is past it', async () => {
    const whole = await media('media/clip.webm');
    expect(whole.status).toBe(200);
    expect(whole.headers.get('content-type')).toBe('video/webm');
    expect(whole.headers.get('accept-ranges')).toBe('bytes');
    expect(whole.headers.get('content-length')).toBe(String(clip.length));
    expect(Buffer.from(await whole.arrayBuffer()).equals(clip)).toBe(true);

    const part = await media('media/clip.webm', { headers: { Range: 'bytes=1000-1999' } });
    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toBe(`bytes 1000-1999/${clip.length}`);
    expect(Buffer.from(await part.arrayBuffer()).equals(clip.subarray(1000, 2000))).toBe(true);

    const end = await media('media/clip.webm', { headers: { Range: 'bytes=-10' } });
    expect(end.status).toBe(206);
    expect(Buffer.from(await end.arrayBuffer()).equals(clip.subarray(clip.length - 10))).toBe(true);

    const past = await media('media/clip.webm', { headers: { Range: `bytes=${clip.length}-` } });
    expect(past.status).toBe(416);
    expect(past.headers.get('content-range')).toBe(`bytes */${clip.length}`);
  });

  it('answers a range for a changed file with the whole file, and an unchanged one with no body', async () => {
    const first = await media('media/clip.webm', { headers: { Range: 'bytes=0-9' } });
    const tag = first.headers.get('etag')!;
    await first.arrayBuffer();
    const stale = await media('media/clip.webm', { headers: { Range: 'bytes=0-9', 'If-Range': '"older"' } });
    expect(stale.status).toBe(200);
    expect(Number(stale.headers.get('content-length'))).toBe(clip.length);
    await stale.arrayBuffer();
    const fresh = await media('media/clip.webm', { headers: { Range: 'bytes=0-9', 'If-Range': tag } });
    expect(fresh.status).toBe(206);
    await fresh.arrayBuffer();
    expect((await media('media/clip.webm', { headers: { 'If-None-Match': tag } })).status).toBe(304);
  });

  it('reads a range from the disk alone, never the whole file', async () => {
    const readFile = vi.spyOn(fs.promises, 'readFile');
    const readSync = vi.spyOn(fs, 'readFileSync');
    const stream = vi.spyOn(fs, 'createReadStream');
    const res = await media('media/clip.webm', { headers: { Range: 'bytes=200000-200099' } });
    expect(Buffer.from(await res.arrayBuffer()).equals(clip.subarray(200000, 200100))).toBe(true);
    const clipFile = path.join(project, 'media', 'clip.webm');
    const named = (p: unknown) => typeof p === 'string' && path.resolve(p).toLowerCase() === clipFile.toLowerCase();
    expect(readFile.mock.calls.some(([p]) => named(p))).toBe(false);
    expect(readSync.mock.calls.some(([p]) => named(p))).toBe(false);
    expect(stream.mock.calls.find(([p]) => named(p))?.[1]).toMatchObject({ start: 200000, end: 200099 });
  });
});

describe('what the media route sends', () => {
  it('sends pictures, videos, sounds and PDFs by their own types, sealed off from the app', async () => {
    for (const [file, type] of [['media/tone.wav', 'audio/wav'], ['docs/spec.pdf', 'application/pdf'], ['art/mark.svg', 'image/svg+xml']]) {
      const res = await media(file);
      expect(res.status, file).toBe(200);
      expect(res.headers.get('content-type')).toBe(type);
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      // An SVG holds scripts: opened on its own, it runs none of them as the app.
      expect(res.headers.get('content-security-policy')).toContain('sandbox');
      await res.arrayBuffer();
    }
  });

  it('describes any file without reading it, and says which the desktop app may open', async () => {
    const zip = await statOf(await media('dist/build.zip', { stat: true }));
    expect(zip).toMatchObject({ path: path.join(project, 'dist', 'build.zip'), relative: 'dist/build.zip', kind: 'other', type: '', size: 1234, opens: true });
    expect(zip.modified).toBeGreaterThan(0);
    expect((await statOf(await media('dist/setup.exe', { stat: true }))).opens).toBe(false);
    expect(await statOf(await media('media/clip.webm', { stat: true }))).toMatchObject({ kind: 'video', type: 'video/webm', size: clip.length });
    expect((await statOf(await media('dist', { stat: true }))).kind).toBe('folder');
    // Found by the end of its path, as the file view finds a file.
    expect((await statOf(await media('clip.webm', { stat: true }))).relative).toBe('media/clip.webm');
  });

  it('finds a file where the file view finds it, and says where it looked when it is nowhere', async () => {
    // One this session's tools used comes first: here a sound in another folder whose name the project also has.
    fs.mkdirSync(path.join(project, 'takes'), { recursive: true });
    fs.writeFileSync(path.join(project, 'takes', 'tone.wav'), clip.subarray(0, 10));
    rt.live.get(session)!.messages.push({ id: 'used-take', role: 'user', origin: 'tool', time: 2, parts: [{ type: 'tool_result', callId: 'c-take', name: 'write', content: 'Wrote', display: { kind: 'file', path: path.join(project, 'takes', 'tone.wav') } }] } as never);
    for (const route of ['media', 'file']) expect((await statOf(await media('tone.wav', { stat: true, route }))).relative, route).toBe('takes/tone.wav');
    const gone = await media('media/gone.webm', { stat: true });
    expect(gone.status).toBe(404);
    expect(await gone.json()).toEqual({ error: 'No such file', code: 'file_not_found', path: 'media/gone.webm', cwd: project, searched: ['session_tools', 'project_path', 'project_filename'] });
    const away = await media(path.join(project, 'media', 'gone.webm'), { stat: true });
    expect(((await away.json()) as { searched: string[] }).searched).toEqual(['exact_path', 'project_suffix']);
  });

  it('sends media only, to the app only', async () => {
    expect((await media('dist/build.zip')).status).toBe(415);
    expect((await media('dist/setup.exe')).status).toBe(415);
    expect((await media('media/missing.webm')).status).toBe(404);
    expect((await media('dist')).status).toBe(404);
    expect((await fetch(new URL(`/api/media?${new URLSearchParams({ session, path: 'media/clip.webm' })}`, server.url))).status).toBe(401);
    // A page served under another name for this address (DNS rebinding) is refused before the token is read.
    const host = await new Promise<number>((resolve) => {
      const req = http.get(new URL(`/api/media?${new URLSearchParams({ session, path: 'media/clip.webm' })}`, server.url), { headers: { Host: 'media.example', Authorization: 'Bearer t' } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', () => resolve(0));
    });
    expect(host).toBe(403);
  });

  it('sends the phone no more than a picture may be, since its replies travel whole', async () => {
    const big = path.join(project, 'media', 'long.webm');
    const fd = fs.openSync(big, 'w');
    fs.ftruncateSync(fd, 31 * 1024 * 1024);
    fs.closeSync(fd);
    try {
      expect((await media('media/long.webm', { phone: true })).status).toBe(413);
      const desk = await media('media/long.webm', { headers: { Range: 'bytes=0-15' } });
      expect(desk.status).toBe(206);
      await desk.arrayBuffer();
    } finally {
      fs.rmSync(big, { force: true });
    }
  });
});

describe('what the media route reads', () => {
  it('reads the session folder, its scratch, and files the session named, from the window and the phone alike', async () => {
    fs.writeFileSync(path.join(scratchDir(project), 'take.webm'), clip.subarray(0, 64));
    for (const phone of [false, true]) {
      expect((await media('media/clip.webm', { phone, stat: true })).status).toBe(200);
      expect((await media(path.join(scratchDir(project), 'take.webm'), { phone, stat: true })).status).toBe(200);
    }
    const far = path.join(outside, 'clip.webm');
    for (const phone of [false, true]) expect((await media(far, { phone, stat: true })).status).toBe(403);
    say(`The draft is at \`${far}.old\`.`);
    expect((await media(far, { stat: true })).status).toBe(403);
    say(`The cut is at \`${far}\`.`);
    for (const phone of [false, true]) expect((await media(far, { phone })).status).toBe(200);
    // Named in this session, not in another.
    expect((await media(far, { id: (await rt.start({ cwd: project, model: 'fake/m1' })).id, stat: true })).status).toBe(403);
  });

  it('refuses a way out of the folder that the session never named', async () => {
    fs.writeFileSync(path.join(outside, 'secret.webm'), clip.subarray(0, 32));
    for (const asked of ['../other/secret.webm', 'media/../../other/secret.webm', path.join(project, '..', 'other', 'secret.webm'), pathToFileURL(path.join(outside, 'secret.webm')).href]) {
      expect((await media(asked, { stat: true })).status, asked).toBe(403);
      expect((await media(asked)).status, asked).toBe(403);
    }
    // Written into the query encoded, it is the same path.
    const res = await fetch(`${server.url.replace(/\/$/, '')}/api/media?session=${session}&path=%2e%2e%2fother%2fsecret.webm`, { headers: { Authorization: 'Bearer t' } });
    expect(res.status).toBe(403);
  });

  it('refuses a link asked for itself, and reaches through a folder link only what the rule allows', async () => {
    fs.writeFileSync(path.join(outside, 'far.webm'), clip.subarray(0, 48));
    fs.symlinkSync(outside, path.join(project, 'linked'), 'junction');
    fs.symlinkSync(path.join(project, 'media'), path.join(project, 'inside'), 'junction');
    // Through a folder linked out of the project: judged where the file really is, outside and never named.
    for (const phone of [false, true]) {
      expect((await media('linked/far.webm', { phone, stat: true })).status).toBe(403);
      expect((await media('linked/far.webm', { phone })).status).toBe(403);
      expect((await media('linked/far.webm', { phone, route: 'file', stat: true })).status).toBe(phone ? 403 : 200);
    }
    // Naming the path through the link names nothing: the session must name where the file is.
    say('The take is in `linked/far.webm`.');
    expect((await media('linked/far.webm', { stat: true })).status).toBe(403);
    // A folder linked within the project leads to files the project holds.
    expect((await media('inside/clip.webm', { stat: true })).status).toBe(200);
    // A link asked for itself, wherever it points.
    expect((await media('linked', { stat: true })).status).toBe(403);
    expect((await media('inside', { stat: true })).status).toBe(403);
    let fileLink = false;
    try {
      fs.symlinkSync(path.join(project, 'media', 'clip.webm'), path.join(project, 'media', 'alias.webm'), 'file');
      fileLink = true;
    } catch {
      // Windows makes file links only for an administrator or in developer mode; folders are linked above.
    }
    if (fileLink) expect((await media('media/alias.webm')).status).toBe(403);
  });

  it.runIf(windows)('goes through no link that leads to another computer, however many links lead there', async (ctx) => {
    // A cloned repository can hold such a link; going through it would have Windows sign in to that computer.
    const share = String.raw`\\127.0.0.1\favilla-fixture-share`;
    try {
      fs.symlinkSync(share, path.join(project, 'remote'), 'dir');
      fs.symlinkSync(share, path.join(home, 'hop'), 'dir');
    } catch {
      ctx.skip(); // Windows makes symbolic links only for an administrator or in developer mode.
    }
    fs.symlinkSync(path.join(home, 'hop'), path.join(project, 'chain'), 'junction');
    const through: string[] = [];
    for (const name of ['stat', 'lstat', 'realpath', 'readFile', 'readdir'] as const) {
      const real = fs.promises[name] as (...a: unknown[]) => unknown;
      vi.spyOn(fs.promises, name).mockImplementation(((p: unknown, ...rest: unknown[]) => {
        if (/[\\/](?:remote|chain|hop)[\\/]/i.test(String(p))) through.push(String(p));
        return real.call(fs.promises, p, ...rest);
      }) as never);
    }
    for (const route of ['media', 'image', 'file']) {
      for (const asked of ['remote/clip.png', 'chain/clip.png', path.join(project, 'remote', 'clip.png'), path.join(home, 'hop', 'clip.png')]) {
        for (const phone of [false, true]) expect((await media(asked, { route, phone, stat: route !== 'image' })).status, `${route} ${asked}`).toBe(403);
      }
    }
    expect(through).toEqual([]);
    const { linkLeadsAway } = await import('../src/util/paths');
    expect(await linkLeadsAway(path.join(project, 'chain', 'a', 'b.png'))).toBe(true);
    expect(await linkLeadsAway(path.join(project, 'media', 'clip.webm'))).toBe(false);
  });

  it.runIf(windows)('refuses another computer, a device and a named stream before touching the disk, on every route', async () => {
    const touched: string[] = [];
    for (const name of ['stat', 'lstat', 'realpath', 'readFile', 'open'] as const) {
      const real = fs.promises[name] as (...a: unknown[]) => unknown;
      vi.spyOn(fs.promises, name).mockImplementation(((p: unknown, ...rest: unknown[]) => {
        touched.push(String(p));
        return real.call(fs.promises, p, ...rest);
      }) as never);
    }
    const asked = [
      '\\\\127.0.0.1\\c$\\Windows\\win.ini',
      '//127.0.0.1/c$/Windows/win.ini',
      'file://127.0.0.1/c$/Windows/win.ini',
      '\\\\?\\C:\\Windows\\win.ini',
      '\\\\.\\C:',
      'con',
      'NUL.png',
      'media/COM1.wav',
      'aux/clip.webm',
      'nul .webm',
      'CONIN$',
      'lpt¹.pdf',
      'media/clip.webm:hidden',
    ];
    for (const route of ['media', 'image', 'file']) {
      for (const file of asked) {
        for (const phone of [false, true]) {
          const res = await media(file, { route, phone, stat: route !== 'image' });
          // The editor's route answers a path whose text names no local file as a bad request, on every system.
          expect(res.status, `${route} ${file}`).toBe(route === 'file' ? 400 : 403);
        }
      }
    }
    expect(touched.filter((p) => /^[\\/]{2}|(?:^|[\\/])(?:con|nul|com1|aux|conin\$|lpt¹)(?:[ .]|$)|:hidden/i.test(p))).toEqual([]);
    // The watch sees the disk: an ordinary path is looked up through it.
    await (await media('media/clip.webm', { stat: true })).arrayBuffer();
    expect(touched.some((p) => p.endsWith('clip.webm'))).toBe(true);
  });
});

describe('what a file is, by its name', () => {
  it('knows the media the page shows', () => {
    expect(mediaOf('a/b/Clip.WEBM')).toEqual({ kind: 'video', type: 'video/webm' });
    expect(mediaOf('scan.pdf')?.kind).toBe('pdf');
    expect(mediaOf('notes.txt')).toBeUndefined();
    expect(mediaOf('Makefile')).toBeUndefined();
  });

  it('knows what the system would run, written as Windows reads it', () => {
    for (const name of ['setup.exe', 'run.BAT', 'tool.js', 'a.vbs', 'b.ps1', 'c.py', 'd.lnk', 'e.url', 'f.reg', 'x.exe.', 'y.exe  ', 'z.settingcontent-ms', 'C:\\x\\installer.msi', 'disk.iso', 'root.cer', 'driver.inf', 'build.vhdx', 'run.sh']) {
      expect(runsWhenOpened(name), name).toBe(true);
    }
    for (const name of ['clip.webm', 'spec.pdf', 'build.zip', 'notes.txt', 'exe', 'readme', 'readmexe', 'setup.exe.zip', 'C:\\x.exe\\notes.txt']) {
      expect(runsWhenOpened(name), name).toBe(false);
    }
  });

  it('refuses shares, devices and streams on Windows only', () => {
    expect(refusedPath('\\\\server\\share\\a.png', true)).toBe('share');
    expect(refusedPath('//server/share/a.png', true)).toBe('share');
    expect(refusedPath('\\\\?\\C:\\a.png', true)).toBe('share');
    expect(refusedPath('C:\\work\\con', true)).toBe('device');
    expect(refusedPath('C:\\work\\Nul.tar.gz', true)).toBe('device');
    expect(refusedPath('C:\\work\\com9\\a.png', true)).toBe('device');
    expect(refusedPath('C:\\work\\a.png:zone', true)).toBe('stream');
    expect(refusedPath('C:\\work\\console.log', true)).toBe('');
    expect(refusedPath('C:\\work\\com10.txt', true)).toBe('');
    expect(refusedPath('C:\\work\\media\\clip.webm', true)).toBe('');
    expect(refusedPath('/home/me/con', false)).toBe('');
    expect(refusedPath('/home/me/a:b.png', false)).toBe('');
  });
});
