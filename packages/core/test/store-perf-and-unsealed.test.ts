import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createRuntime } from '../src/runtime';
import { BlobStore } from '../src/store/blobs';
import { fakeKeyStores, isSealed, resetSealKey, sealing, setSealing } from '../src/store/seal';
import { SessionStore } from '../src/store/sessions';
import { logTokens, tokens } from '../src/store/token-log';
import { storageView } from '../src/store/usage';
import type { Message, SessionMeta } from '../src/types';

let root: string, store: SessionStore, snapshot: string, journal: string;
const meta = (id: string, more: Partial<SessionMeta> = {}): SessionMeta => ({ id, cwd: root, title: id, created: 1,
  updated: 1, provider: 'fixture', model: 'test', effort: 'off', mode: 'build', profile: 'favilla', ...more });
const msg = (id: string): Message => ({ id, role: 'user', parts: [{ type: 'text', text: id }], time: 1 });
const ids = (rows: SessionMeta[]) => rows.map(m => m.id);
const priorSealing = sealing();

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'store-perf-'));
  vi.stubEnv('FAVILLA_HOME', path.join(root, '.favilla'));
  store = new SessionStore();
  snapshot = path.join(store.root, 'index.json');
  journal = path.join(store.root, 'index.journal.jsonl');
  setSealing(false);
});
afterEach(() => {
  store.flushIndex();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetSealKey();
  setSealing(priorSealing);
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 });
});

it('starts plain in the standard home without consulting a key store and reloads explicit encryption', async () => {
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  vi.stubEnv('FAVILLA_TEST_DATA_KEY', undefined);
  const keyStore = vi.fn(() => null);
  const undo = fakeKeyStores('win32', keyStore);
  setSealing(true);
  const rt = createRuntime(root);
  try {
    expect(sealing()).toBe(false);
    const m = meta('plain');
    rt.store.create(m, 'plain system');
    rt.store.flushIndex();
    expect(JSON.parse(fs.readFileSync(`${rt.store.dataDir(m)}.jsonl`, 'utf8')).system).toBe('plain system');
    expect(JSON.parse(fs.readFileSync(journal, 'utf8'))).toMatchObject({ op: 'put', id: m.id });
    rt.store.flushIndex(true);
    expect(JSON.parse(fs.readFileSync(snapshot, 'utf8')).plain.meta).toEqual(m);
    const blob = rt.store.blobs.put('plain blob', false);
    expect(fs.readFileSync(path.join(rt.store.blobs.root, blob.slice(0, 2), blob), 'utf8')).toBe('plain blob');
    logTokens({ at: 0, session: m.id, cwd: root, provider: 'fixture', model: 'test', kind: 'main', cost: 0, ...tokens(undefined) });
    expect(JSON.parse(fs.readFileSync(path.join(root, '.favilla', 'usage', '1970-01.jsonl'), 'utf8')).session).toBe(m.id);
    expect(keyStore).not.toHaveBeenCalled();
    vi.stubEnv('FAVILLA_TEST_DATA_KEY', Buffer.alloc(32, 7).toString('base64'));
    resetSealKey();
    fs.writeFileSync(path.join(root, '.favilla', 'config.json'), '{"storage":{"encrypt":true}}');
    rt.reload();
    expect(sealing()).toBe(true);
    rt.store.saveMeta(m);
    rt.store.flushIndex();
    expect(fs.readFileSync(journal, 'utf8')).toMatch(/^~/);
    rt.store.flushIndex(true);
    expect(isSealed(fs.readFileSync(snapshot))).toBe(true);
    vi.stubEnv('FAVILLA_SEAL', '0');
    rt.reload();
    expect(sealing()).toBe(false);
  } finally { await rt.shutdown(); undo(); }
});

it('opens an older sealed snapshot, hot lines, archive and blob with encryption omitted', async () => {
  setSealing(true);
  const hot = meta('hot'), cold = meta('cold');
  for (const m of [hot, cold]) store.create(m, m.id);
  const blob = store.blobs.put('old blob');
  store.flushIndex(true);
  expect(await store.freeze(cold.id)).toBe(true);
  const rt = createRuntime(root);
  try {
    expect(sealing()).toBe(false);
    expect(rt.store.load('hot')?.system).toBe('hot');
    expect((await rt.store.loadAsync('cold'))?.system).toBe('cold');
    expect((await rt.store.blobs.getAsync(blob))?.toString()).toBe('old blob');
    rt.store.saveMessage(hot, msg('mixed'));
    expect(rt.store.load('hot')?.messages).toEqual([msg('mixed')]);
  } finally { await rt.shutdown(); }
});

it('journals every mutation, ignores an unterminated record and preserves concurrent deltas on fold', () => {
  const a = meta('a'), b = meta('b');
  const other = new SessionStore(store.root);
  store.create(a, 'a');
  store.flushIndex();
  const before = fs.readFileSync(snapshot);
  store.saveMeta({ ...a, title: 'renamed' });
  store.flushIndex();
  other.create(b, 'b');
  other.flushIndex();
  store.touch({ ...a, updated: 7 });
  store.flushIndex();
  expect(other.peekIndex()?.a.meta.updated).toBe(7);
  other.delete('b');
  const lines = fs.readFileSync(journal, 'utf8').trimEnd().split('\n').map(s => JSON.parse(s));
  expect(lines.map(d => [d.op, d.id])).toEqual([['put','a'], ['put','a'], ['put','b'], ['put','a'], ['del','b']]);
  expect(fs.readFileSync(snapshot)).toEqual(before);
  fs.appendFileSync(journal, '{"op":"del","id":"a"}');
  expect(new SessionStore(store.root).metaOf('a')?.updated).toBe(7);
  store.create(meta('c'), 'c');
  store.flushIndex();
  expect(ids(new SessionStore(store.root).list())).toEqual(['a', 'c']);
  const replayable = fs.readFileSync(journal);
  other.flushIndex(true);
  expect(fs.existsSync(journal)).toBe(false);
  expect(Object.keys(JSON.parse(fs.readFileSync(snapshot, 'utf8')))).toEqual(['a', 'c']);
  fs.writeFileSync(journal, replayable);
  expect(ids(new SessionStore(store.root).list())).toEqual(['a', 'c']);
});

it('folds at the record and byte thresholds without rewriting the snapshot below them', () => {
  const a = meta('touch');
  store.create(a, 's');
  store.flushIndex();
  const read = vi.spyOn(fs, 'readFileSync');
  for (let i = 1; i < 63; i++) { store.touch({ ...a, updated: i }); store.flushIndex(); }
  expect(read.mock.calls.some(([file]) => file === snapshot || file === journal)).toBe(false);
  expect(fs.readFileSync(journal, 'utf8').trimEnd().split('\n')).toHaveLength(63);
  store.touch({ ...a, updated: 63 });
  store.flushIndex();
  expect(fs.existsSync(journal)).toBe(false);
  expect(JSON.parse(fs.readFileSync(snapshot, 'utf8')).touch.meta.updated).toBe(63);
  const title = '界'.repeat(24_000);
  store.touch({ ...a, title });
  store.flushIndex();
  expect(fs.existsSync(journal)).toBe(false);
  expect(new SessionStore(store.root).metaOf('touch')?.title).toBe(title);
});

it('refreshes sorted folder and lineage views after touches, external edits and deletion', async () => {
  const a = meta('a'), b = meta('b', { cwd: root.toUpperCase(), updated: 3, replaces: ['old'], base: { id: 'a', messages: 0 } });
  const child = meta('child', { parentId: b.id, updated: 4 });
  for (const m of [a, b, child]) store.create(m, 's');
  store.flushIndex();
  expect(ids(store.list({ cwd: root }))).toEqual(['b','a']);
  const stat = vi.spyOn(fs, 'statSync');
  expect(ids(store.list({ cwd: root, children: true }))).toEqual(['child','b','a']);
  expect(store.replacementOf('old')?.id).toBe('b');
  expect(store['readers']('a')).toEqual(['b']);
  expect(stat).not.toHaveBeenCalled();
  store.touch({ ...a, updated: 10 });
  expect(ids(store.list({ limit: 1 }))).toEqual(['a']);
  store.list().reverse();
  expect(ids(store.list())).toEqual(['a','b']);
  store.delete('a');
  expect(ids(store.list())).toEqual(['b']);
  const other = new SessionStore(store.root);
  other.saveMeta({ ...b, replaces: ['older'] });
  other.flushIndex();
  store.peekIndex();
  expect(store.replacementOf('old')).toBeUndefined();
  expect(store.replacementOf('older')?.id).toBe('b');
  const list = vi.spyOn(store, 'list');
  expect((await storageView(store, true)).sessions.count).toBe(1);
  expect(list.mock.calls).toEqual([[{ limit: 100_000 }]]);
  store.delete('b');
  expect(store['readers']('a')).toEqual([]);
  expect(store.everyMeta()).toEqual([]);
});

it('reuses hot checks only while the writer owns the lease', async () => {
  const m = meta('hot');
  store.locks.take(m.id);
  store.create(m, 'hot');
  store.flushIndex();
  const exists = vi.spyOn(fs, 'existsSync'), mkdir = vi.spyOn(fs, 'mkdirSync');
  store.saveMessage(m, msg('first'));
  expect(exists).not.toHaveBeenCalled();
  expect(mkdir).not.toHaveBeenCalled();
  store.locks.release(m.id);
  const peer = new SessionStore(store.root);
  expect(await peer.freeze(m.id)).toBe(true);
  store.locks.take(m.id);
  store.saveMessage(m, msg('next'));
  store.locks.release(m.id);
  expect(store.load(m.id)?.messages).toEqual([msg('first'), msg('next')]);
});

it('hydrates images and searches a nested cold base prefix without synchronous payload reads', async () => {
  const a = meta('a'), b = meta('b', { base: { id: 'a', messages: 1 } }), c = meta('c', { base: { id: 'b', messages: 1 } });
  const image = { type: 'image' as const, mediaType: 'image/png', data: Buffer.from('image bytes').toString('base64') };
  for (const m of [a, b, c]) { store.create(m, 's'); if (m.base) store.saveBase(m, m.base); }
  const hit = msg('prefix');
  hit.parts.push(image);
  store.saveMessage(a, hit);
  store.saveMessage(a, msg('outside'));
  store.flushIndex();
  for (const m of [a,b]) expect(await store.freeze(m.id)).toBe(true);
  const expected = store.load(c.id);
  const other = new SessionStore(store.root);
  other.list();
  const read = vi.spyOn(fs, 'readFileSync'), decompress = vi.spyOn(zlib, 'brotliDecompressSync');
  expect(await other.loadAsync(c.id)).toEqual(expected);
  expect(expected?.messages[0].parts[1]).toMatchObject({ data: image.data });
  expect((await other.search('prefix')).ids.sort()).toEqual(['a','b','c']);
  expect((await other.search('outside')).ids).toEqual(['a']);
  expect(read.mock.calls.filter(([file]) => /(?:\.jsonl(?:\.br)?|\.bin|\.br)$/.test(String(file)))).toEqual([]);
  expect(decompress).not.toHaveBeenCalled();
});

it('bounds decoded bytes, promotes cache hits, isolates buffers and skips oversized blobs', async () => {
  const blobs = new BlobStore(path.join(root, 'blobs'));
  const ids = Array.from({ length: 9 }, (_, i) => blobs.put(Buffer.alloc(2 * 1024 * 1024, i), false));
  for (const id of ids.slice(0, 8)) await blobs.getAsync(id);
  (await blobs.getAsync(ids[0]))![0] = 123;
  await blobs.getAsync(ids[8]);
  const read = vi.spyOn(fsp, 'readFile');
  expect((await blobs.getAsync(ids[0]))![0]).toBe(0);
  expect(read).not.toHaveBeenCalled();
  await blobs.getAsync(ids[1]);
  expect(read).toHaveBeenCalledTimes(1);
  const big = blobs.put(Buffer.alloc(2 * 1024 * 1024 + 1));
  expect((await blobs.getAsync(big))?.length).toBe(2 * 1024 * 1024 + 1);
  await blobs.getAsync(big);
  expect(read).toHaveBeenCalledTimes(3);
  expect(await blobs.getAsync('../bad')).toBeNull();
  fs.rmSync(path.join(blobs.root, ids[0].slice(0,2), ids[0]));
  expect(await blobs.getAsync(ids[0])).toBeNull();
});
