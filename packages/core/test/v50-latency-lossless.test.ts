import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRuntime, startServer } from '../src/index';
import { discoverSkills } from '../src/prompt/skills';
import { fileDigest } from '../src/tools/filestate';

describe('v50 lossless startup, switch hydration, and combined create+send fast paths', () => {
  let tmpRoot = '';
  let homeDir = '';
  let workDir = '';
  let prevHome: string | undefined;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-v50-'));
    homeDir = path.join(tmpRoot, 'home');
    workDir = path.join(tmpRoot, 'work');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    prevHome = process.env.FAVILLA_HOME;
    process.env.FAVILLA_HOME = homeDir;
  });

  afterEach(async () => {
    if (prevHome === undefined) delete process.env.FAVILLA_HOME;
    else process.env.FAVILLA_HOME = prevHome;
    await fs.promises.rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('serves /api/bootstrap in one round-trip and handles missing or unknown session IDs gracefully', async () => {
    fs.writeFileSync(
      path.join(homeDir, 'config.json'),
      JSON.stringify({
        model: 'local/m1',
        providers: {
          local: {
            api: 'openai-chat',
            baseUrl: 'http://127.0.0.1:59998/v1',
            auth: 'none',
            models: { m1: { name: 'M1', contextWindow: 64000, maxOutput: 4096 } },
          },
        },
      }),
    );
    const rt = createRuntime(workDir, { interactive: true });
    const seeded = await rt.start({ cwd: workDir, title: 'Bootstrap Target', deferProjectFacts: true });
    await seeded.projectFactsReady?.catch(() => {});
    rt.store.saveMessage(seeded.meta, {
      id: 'm_boot_1',
      role: 'user',
      origin: 'user',
      parts: [{ type: 'text', text: 'hello bootstrap' }],
      time: Date.now(),
    });
    rt.close(seeded.id);

    const srv = await startServer({ runtime: rt, port: 0, token: 'v50tok' });
    try {
      const headers = { Authorization: 'Bearer v50tok' };
      const withSession = await fetch(`${srv.url}api/bootstrap?limit=50&session=${encodeURIComponent(seeded.id)}`, { headers }).then((r) => r.json());
      expect(withSession.info.version).toMatch(/^\d+\.\d+\.\d+$/);
      expect(Array.isArray(withSession.providers)).toBe(true);
      expect(withSession.sessions.some((s: { id: string }) => s.id === seeded.id)).toBe(true);
      expect(withSession.session?.meta.id).toBe(seeded.id);
      expect(withSession.session?.messages).toHaveLength(1);

      const unknownSession = await fetch(`${srv.url}api/bootstrap?limit=50&session=missing-session-id`, { headers });
      expect(unknownSession.status).toBe(200);
      const unknownJson = await unknownSession.json();
      expect(unknownJson.session).toBeNull();
      expect(unknownJson.sessions.length).toBeGreaterThanOrEqual(1);
    } finally {
      await srv.close();
      await rt.shutdown();
    }
  });

  it('defers disk file-digest hydration on cold view open while preserving stale-read evidence and image IDs before turns', async () => {
    const trackedFile = path.join(workDir, 'tracked.txt');
    fs.writeFileSync(trackedFile, 'line one\n');
    fs.writeFileSync(
      path.join(homeDir, 'config.json'),
      JSON.stringify({
        model: 'local/m1',
        providers: {
          local: {
            api: 'openai-chat',
            baseUrl: 'http://127.0.0.1:59998/v1',
            auth: 'none',
            models: { m1: { name: 'M1', contextWindow: 64000, maxOutput: 4096, vision: true } },
          },
        },
      }),
    );

    const rt1 = createRuntime(workDir, { interactive: true });
    const s1 = await rt1.start({ cwd: workDir, deferProjectFacts: true });
    await s1.projectFactsReady?.catch(() => {});
    const blobId = rt1.store.blobs.put(Buffer.from('89504e470d0a1a0a', 'hex'), false);
    rt1.store.saveMessage(s1.meta, {
      id: 'm_u1',
      role: 'user',
      origin: 'user',
      parts: [
        { type: 'image', id: 'img-04', mediaType: 'image/png', data: '', blob: blobId, width: 16, height: 16 },
        { type: 'text', text: 'read tracked.txt' },
      ],
      time: Date.now() - 300,
      turn: 't1',
    });
    rt1.store.saveMessage(s1.meta, {
      id: 'm_a1',
      role: 'assistant',
      parts: [{ type: 'tool_call', id: 'c_read_1', name: 'read', input: { paths: [trackedFile] } }],
      time: Date.now() - 200,
      turn: 't1',
    });
    rt1.store.saveMessage(s1.meta, {
      id: 'm_r1',
      role: 'user',
      origin: 'tool',
      parts: [
        {
          type: 'tool_result',
          callId: 'c_read_1',
          name: 'read',
          content: `==> ${trackedFile}:1 <==\n1\tline one\n`,
          isError: false,
          evidence: { reads: [{ path: trackedFile, digest: fileDigest(trackedFile)!, total: 1, ranges: [[1, 1]] }] },
        },
      ],
      time: Date.now() - 100,
      turn: 't1',
    });
    await rt1.shutdown();

    // Mutate trackedFile on disk while the session is closed so resume hydration must detect the external edit.
    await new Promise((r) => setTimeout(r, 20));
    fs.writeFileSync(trackedFile, 'line one changed externally\n');

    const rt2 = createRuntime(workDir, { interactive: true });
    try {
      const deferred = await rt2.get(s1.id, { interactive: true, deferHydration: true });
      expect(deferred.messages).toHaveLength(3);
      // Requesting full session readiness (or starting any turn/fork) synchronously finishes hydration.
      const ready = await rt2.get(s1.id, { interactive: true });
      expect(ready).toBe(deferred);
      const nextImg = (ready as unknown as { allocImageId: () => string }).allocImageId();
      expect(nextImg).toBe('img-05');
      const notes = (ready as unknown as { notes: string[] }).notes;
      expect(notes.some((n) => n.includes('tracked.txt'))).toBe(true);
    } finally {
      await rt2.shutdown();
    }
  });

  it('creates a session and starts its first turn in one POST /api/sessions round-trip with live.preparing set', async () => {
    let releaseGateway!: () => void;
    const holdGateway = new Promise<void>((r) => {
      releaseGateway = r;
    });
    const mockModel = http.createServer(async (_req, res) => {
      await holdGateway;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end('data: [DONE]\n\n');
    });
    await new Promise<void>((r) => mockModel.listen(0, '127.0.0.1', () => r()));
    const modelPort = (mockModel.address() as { port: number }).port;

    fs.writeFileSync(
      path.join(homeDir, 'config.json'),
      JSON.stringify({
        model: 'local/m1',
        providers: {
          local: {
            api: 'openai-chat',
            baseUrl: `http://127.0.0.1:${modelPort}/v1`,
            auth: 'none',
            models: { m1: { name: 'M1', contextWindow: 64000, maxOutput: 4096 } },
          },
        },
      }),
    );

    const rt = createRuntime(workDir, { interactive: true });
    const srv = await startServer({ runtime: rt, port: 0, token: 'v50tok' });
    try {
      const res = await fetch(`${srv.url}api/sessions`, {
        method: 'POST',
        headers: { Authorization: 'Bearer v50tok', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          cwd: workDir,
          mode: 'plan',
          send: { text: '先帮我梳理架构方案', mode: 'plan' },
        }),
      });
      expect(res.status).toBe(200);
      const view = await res.json();
      expect(view.sent).toBe(true);
      expect(view.meta.mode).toBe('plan');
      expect(view.status).toBe('running');
      const visibleUserText =
        view.live?.preparing?.text ??
        view.messages?.find((m: { role: string }) => m.role === 'user')?.parts?.find((p: { type: string; synthetic?: boolean }) => p.type === 'text' && !p.synthetic)?.text;
      expect(visibleUserText).toBe('先帮我梳理架构方案');
    } finally {
      releaseGateway();
      await srv.close();
      await rt.shutdown();
      await new Promise<void>((r) => mockModel.close(() => r()));
    }
  });

  it('keeps project-local skill discovery live while caching global skill directories', () => {
    const before = discoverSkills(workDir);
    expect(before.some((s) => s.name === 'v50-live-project-skill')).toBe(false);

    const skillFolder = path.join(workDir, '.agents', 'skills', 'v50-live-project-skill');
    fs.mkdirSync(skillFolder, { recursive: true });
    fs.writeFileSync(
      path.join(skillFolder, 'SKILL.md'),
      '---\nname: v50-live-project-skill\ndescription: Immediate live project skill check.\n---\nBody\n',
    );

    const after = discoverSkills(workDir);
    expect(after.some((s) => s.name === 'v50-live-project-skill')).toBe(true);
  });
});
