import { HttpError, readMode, readBody, changeOp, cachedDiff, send } from './http-protocol';
import { messageView, type MessageCursor } from './message-view';
import http from 'node:http';
import fs from 'node:fs';
import { removeUiSessions } from '../config/ui-state';
import path from 'node:path';
import { type Runtime } from '../runtime';
import type { Effort, ImagePart, Message, PermissionDecision, ReturnedInput, ToolResultPart } from '../types';
import { makeDiff } from '../tools/diffutil';
import { dirExists } from '../util/paths';
import { servedIn } from '../tools/jobs';
import { shellJobWords } from '../i18n';
import { previewOf } from './preview';
import { debug } from '../util/log';
import { fullContent, fullDisplay, lighten, withImages } from '../store/pack';
import { timedSync } from '../util/slow';
import { findInSession } from './find';
import { followedSessions } from './follow';
import { SessionHeldError } from '../store/locks';

function stringList(body: unknown, key: string, max: number): string[] {
  const list: unknown = body && typeof body === 'object' ? Reflect.get(body, key) : undefined;
  if (!Array.isArray(list) || list.length > max || !list.every(v => typeof v === 'string')) throw new HttpError(400, `Expected ${key} to contain at most ${max} strings.`);
  return list;
}

export function sessionRoutes(rt: Runtime, followed: ReturnType<typeof followedSessions>, opening: Set<Promise<unknown>>,
  isClosed: () => boolean, keysReady: () => Promise<unknown> | undefined, blobUrl: (id: string) => string,
  lightReturned: (items: ReturnedInput[]) => ReturnedInput[]) {
  const sessionView = async (id: string, cursor?: MessageCursor) => {
    const home = followed.homeOf(id);
    if (home) {
      const view = followed.view(id, home, cursor);
      if (!view) throw new HttpError(404, 'No such session');
      return view;
    }
    let s: Awaited<ReturnType<typeof rt.get>>;
    try {
      s = await rt.get(id, { interactive: true, deferHydration: true });
    } catch (e) {
      // Held by another process: shown as it is on disk, and followed while a page has it open.
      const view = e instanceof SessionHeldError ? followed.view(id, undefined, cursor) : null;
      if (view) return view;
      throw e;
    }
    return {
      meta: s.meta,
      ...timedSync('view built', () => messageView(s.messages, m => lighten(m, rt.store.blobs, blobUrl), cursor)),
      activeStart: s.activeStart,
      todos: s.todos,
      usage: { ...s.usage, contextTokens: s.contextTokens },
      status: s.status,
      pending: s.pendingRequests(),
      queued: s.queued,
      held: s.held,
      model: s.modelInfo,
      turns: s.checkpoints.turns(),
      live: s.liveState(),
      returned: lightReturned(s.unreadInputs()),
    };
  };

  function findResult(messages: Message[], callId: string | undefined): ToolResultPart | null {
    if (!callId) return null;
    for (const m of messages) for (const p of m.parts) if (p.type === 'tool_result' && p.callId === callId) return p;
    return null;
  }

  function childResult(sessionId: string, callId: string | undefined): ToolResultPart | null {
    for (const child of rt.store.list({ children: true }).filter((m) => m.parentId === sessionId)) {
      // A sub-agent still at work lives in its parent, not in rt.live; its file lags behind its latest results.
      const running = [...rt.live.values()].map((s) => s.descendant(child.id)).find(Boolean);
      const rec = running ?? rt.live.get(child.id) ?? rt.store.load(child.id);
      const hit = rec && (findResult(rec.messages, callId) ?? childResult(child.id, callId));
      if (hit) return hit;
    }
    return null;
  }


  function assertDeletable(id: string) {
    const holder = rt.store.locks.holder(id);
    if (holder) throw new HttpError(409, `Session ${id} is open in another Favilla (process ${holder.pid}). Close it there first, then delete it.`);
  }

  function deleteSession(id: string) {
    rt.close(id);
    rt.store.delete(id);
  }

  function listSessions(cwd?: string, rawLimit?: string | number | null) {
    const liveOf = (id: string) => {
      const s = rt.live.get(id);
      return s ? (s.status === 'idle' && s.backgroundRuns().length ? 'running' : s.status) : null;
    };
    const limit = Math.min(Math.max(Number(rawLimit) || 300, 1), 2000);
    const own = rt.store.list({ cwd, limit }).map((m) => ({ ...m, live: liveOf(m.id) }));
    const others = followed.list(cwd, limit);
    return others.length ? [...own, ...others].sort((x, y) => y.updated - x.updated).slice(0, limit) : own;
  }

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse, url: URL, parts: string[]): Promise<void> => {
    const [a, b, c, d] = parts;
    const method = req.method ?? 'GET';
    if (a === 'folders' && b === 'check' && !c && method === 'POST') {
      const paths = stringList(await readBody(req), 'paths', 200);
      const existing: string[] = [], missing: string[] = [];
      for (const p of paths) (fs.existsSync(p) ? existing : missing).push(p);
      return send(res, 200, { existing, missing });
    }
    if (a === 'sessions') {
      await keysReady();
      if (b === 'search' && !c && method === 'GET') {
        const limit = url.searchParams.get('limit');
        return send(res, 200, await rt.store.search(url.searchParams.get('q') ?? '', limit !== null && /^\d+$/.test(limit) ? Number(limit) : 100, rt.live));
      }
      if (b === 'batch-delete' && !c && method === 'POST') {
        const requested = new Set(stringList(await readBody(req), 'ids', 500));
        const local = new Set(rt.store.list({ children: true }).map(m => m.id));
        const ids = [...requested].filter(id => id !== 'home' && local.has(id));
        ids.forEach(assertDeletable);
        const deleted = new Set<string>();
        try {
          for (const id of ids) rt.close(id);
          rt.store.deleteMany(ids, id => deleted.add(id));
        } finally {
          if (deleted.size) removeUiSessions(deleted);
        }
        return send(res, 200, { ok: true, deleted: [...deleted] });
      }
      if (!b && method === 'GET') {
        // Without a folder: every folder's, for the sidebar that lists them all.
        const cwd = url.searchParams.get('cwd') ?? undefined;
        return send(res, 200, listSessions(cwd, url.searchParams.get('limit')));
      }
      if (!b && method === 'POST') {
        const body = await readBody(req);
        if (isClosed()) return;
        const cwd = body.cwd && dirExists(body.cwd) ? body.cwd : rt.cwd;
        const start = rt.start({ cwd, model: body.model, effort: body.effort as Effort, mode: readMode(body.mode), interactive: true, deferProjectFacts: true });
        // Closing the server must also finish the reads started for windows that never sent a message.
        const facts = start.then((session) => session.projectFactsReady);
        opening.add(facts);
        const forget = () => { opening.delete(facts); };
        void facts.then(forget, forget);
        const s = await start;
        let sent = false;
        if (body.send && typeof body.send === 'object') {
          const sendBody = body.send as { text?: unknown; images?: ImagePart[]; interrupt?: unknown; mode?: unknown };
          const parsedMode = readMode(sendBody.mode);
          if (parsedMode) s.setMode(parsedMode);
          const sendText = String(sendBody.text ?? '');
          const sendImages: ImagePart[] = (sendBody.images ?? []).map((i: ImagePart) => ({ type: 'image', mediaType: i.mediaType, data: i.data, name: i.name }));
          if (sendText.trim() || sendImages.length) {
            sent = true;
            s.send(sendText, sendImages, { interrupt: !!sendBody.interrupt }).catch((e) => debug('server', 'send failed', String(e)));
          }
        }
        const view = await sessionView(s.id);
        return send(res, 200, sent ? { ...view, sent: true } : view);
      }
      if (b && !c && method === 'GET') {
        const after = url.searchParams.get('after') ?? undefined;
        const raw = url.searchParams.get('count');
        const count = raw !== null && /^\d+$/.test(raw) ? Number(raw) : undefined;
        return send(res, 200, await sessionView(b, { after, count }));
      }
      if (b && c === 'follow' && method === 'GET') {
        if (followed.stream(req, res, b, Math.max(0, Number(url.searchParams.get('after')) || 0), followed.homeOf(b))) return;
        throw new HttpError(404, 'No such session');
      }
      // Another Favilla folder's sessions are only read here, from its files: nothing else reaches the runtime, which
      // would look for them in this folder.
      if (b && (c || method !== 'GET') && followed.homeOf(b)) throw new HttpError(409, 'This session is in another Favilla folder and opens read-only here.');
      if (b && !c && method === 'DELETE') {
        // A terminal (favilla -c) or another app that has it open goes on writing to it: deleted under it, the session
        // came back as a file of the lines written since, with no start.
        assertDeletable(b);
        deleteSession(b);
        return send(res, 200, { ok: true });
      }
      if (b && c === 'find') {
        // The scan yields to streaming turns, so the page can have moved on before it ends: a find bar drops its
        // request when the words change. Only that ends a scan. Another window's search of the same session does
        // not: two find bars on one session ask at the same moment whenever a message arrives.
        const controller = new AbortController();
        const gone = () => controller.abort();
        res.once('close', gone);
        try {
          const s = await rt.get(b, { interactive: true });
          const result = await findInSession(s.messages, url.searchParams.get('q') ?? '', rt.store.blobs, 5000, controller.signal);
          if (!controller.signal.aborted) return send(res, 200, result);
        } catch (e) {
          if (!controller.signal.aborted) throw e;
        } finally {
          res.off('close', gone);
        }
        return;
      }
      if (b && c) {
        const body = method === 'POST' ? await readBody(req) : {};
        const reads = ['preview', 'context', 'result', 'changes', 'job-output'].includes(c);
        if (!reads) rt.assertWritable(b);
        const s = await rt.get(b, { interactive: true });
        if (!reads) rt.assertWritable(b);
        switch (c) {
          case 'job-output':
          case 'stop-job': {
            const read = c === 'job-output';
            if (method !== (read ? 'GET' : 'POST')) throw new HttpError(405, shellJobWords.method);
            const id = read ? url.searchParams.get('jobId') : body.jobId;
            const owner = (read ? url.searchParams.get('ownerSessionId') : body.ownerSessionId) ?? b;
            if (typeof id !== 'string' || !/^job_[1-9]\d*$/.test(id) || typeof owner !== 'string') throw new HttpError(404, shellJobWords.missing);
            if (read) {
              const lines = Number(url.searchParams.get('lines') ?? 40);
              const bytes = Number(url.searchParams.get('bytes') ?? 8192);
              if (!Number.isInteger(lines) || lines < 1 || lines > 200 || !Number.isInteger(bytes) || bytes < 1 || bytes > 65536) throw new HttpError(400, shellJobWords.limits);
              const tail = await s.shellJobOutput(owner, id, lines, bytes);
              if (!tail) throw new HttpError(404, shellJobWords.missing);
              return send(res, 200, tail);
            }
            const stopped = s.stopShellJob(owner, id);
            if (stopped === 'missing') throw new HttpError(404, shellJobWords.missing);
            if (stopped === 'ended') throw new HttpError(409, shellJobWords.ended);
            return send(res, 202, { ok: true });
          }
          case 'preview': {
            // The pages this session's folder serves (its dev servers), newest first; the one asked for, or the
            // newest, behind the proxy that adds point-and-tell.
            const pages = servedIn(s.meta.cwd);
            const want = url.searchParams.get('url') ?? (typeof body.url === 'string' ? body.url : '');
            const page = pages.find((x) => x.url === want) ?? pages[0];
            return send(res, 200, { pages, ...(page ? { url: page.url, proxied: await previewOf(page.url) } : {}) });
          }
          case 'send': {
            const images: ImagePart[] = (body.images ?? []).map((i: ImagePart) => ({ type: 'image', mediaType: i.mediaType, data: i.data, name: i.name }));
            s.send(String(body.text ?? ''), images, { interrupt: !!body.interrupt }).catch((e) => debug('server', 'send failed', String(e)));
            return send(res, 200, { ok: true });
          }
          case 'steer':
            return send(res, 200, { ok: s.steerQueued(typeof body.id === 'string' && body.id ? body.id : undefined) });
          case 'edit-queued':
            return send(res, 200, { ok: s.editQueued(String(body.id ?? ''), String(body.text ?? '')) });
          case 'retry':
            s.retry()?.catch((e) => debug('server', 'retry failed', String(e)));
            return send(res, 200, { ok: true });
          case 'abort':
            s.abort();
            return send(res, 200, { ok: true });
          case 'stop-child':
            // One sub-agent, at any depth; the agent that started it goes on.
            return send(res, 200, { ok: s.stopChild(String(body.child ?? '')) });
          case 'returned':
            s.acknowledgeInputs(Array.isArray(body.ids) ? body.ids.filter((id: unknown) => typeof id === 'string') : []);
            return send(res, 200, { ok: true });
          case 'unqueue': {
            // A message sent while the agent works, taken back before it was read: its text and images, to edit.
            const back = s.withdraw(String(body.id ?? ''));
            return send(res, 200, back ? { ok: true, ...back } : { ok: false });
          }
          case 'permission':
            return send(res, 200, { ok: s.respondPermission(body.id, body.decision as PermissionDecision) });
          case 'answer':
            return send(res, 200, { ok: s.answerQuestion(body.id, body.answers ?? null) });
          case 'plan':
            return send(res, 200, { ok: s.respondPlan(body.id, !!body.approved, body.feedback) });
          case 'settings': {
            const mode = readMode(body.mode);
            if (body.model) await s.setModel(body.model);
            if (body.effort) s.setEffort(body.effort);
            if (mode) s.setMode(mode);
            if (typeof body.title === 'string') s.setTitle(body.title);
            if ('goal' in body) {
              const g = body.goal as { objective?: unknown; criteria?: unknown } | null;
              if (g && String(g.objective ?? '').trim()) s.setUserGoal(String(g.objective), Array.isArray(g.criteria) ? g.criteria.map(String) : []);
              else s.setGoal(undefined);
            }
            return send(res, 200, await sessionView(b));
          }
          case 'compact': {
            // During a turn it waits for the turn's next step: the answer comes now, the compaction's events later.
            const queued = s.busy;
            const done = s.compact('manual');
            if (queued) {
              done.catch(() => {});
              return send(res, 200, { ok: true, queued: true });
            }
            await done;
            return send(res, 200, { ok: true });
          }
          case 'context':
            return send(res, 200, s.contextReport());
          case 'fork': {
            // Branch at a message; `undo` first puts back the files this session changed from that point on, `replace`
            // drops the conversation after it instead of keeping it beside the branch.
            const where = body.where === 'after' ? 'after' : 'before';
            const message = String(body.message ?? '');
            let images: ImagePart[] | undefined;
            if ('images' in body) {
              if (!Array.isArray(body.images)) throw new HttpError(400, 'Expected a list of images.');
              let originals: ImagePart[] | undefined;
              images = body.images.map((item: Record<string, unknown> | null) => {
                if (!item || typeof item !== 'object') throw new HttpError(400, 'Invalid image.');
                if ('keep' in item) {
                  const index = item.keep;
                  if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) throw new HttpError(400, 'Invalid image index.');
                  if (!originals) {
                    const original = s.messages.find(m => m.id === message && m.role === 'user');
                    originals = original ? withImages(structuredClone(original), rt.store.blobs, true).parts.filter((p): p is ImagePart => p.type === 'image') : [];
                  }
                  const kept = originals[index];
                  if (!kept?.data) throw new HttpError(400, 'No such original image.');
                  return { type: 'image', mediaType: kept.mediaType, data: kept.data, name: kept.name };
                }
                if (typeof item.mediaType !== 'string' || typeof item.data !== 'string' || !item.data || (item.name !== undefined && typeof item.name !== 'string')) throw new HttpError(400, 'Expected image data and mediaType.');
                return { type: 'image', mediaType: item.mediaType, data: item.data, name: item.name };
              });
            }
            const { session: branch, restored } = await rt.branch(s, message, where, { undo: !!body.undo, text: typeof body.text === 'string' ? body.text : undefined, images, replace: !!body.replace });
            const after = typeof body.after === 'string' && body.after ? body.after : undefined;
            const count = typeof body.count === 'number' && Number.isSafeInteger(body.count) && body.count >= 0 ? body.count : undefined;
            return send(res, 200, { ...(await sessionView(branch.id, { after, count })), restored });
          }
          case 'reload-rules':
            await s.reloadRules();
            return send(res, 200, { ok: true });
          case 'undo':
            if (typeof body.point === 'string' && body.point && body.turn === undefined)
              return send(res, 200, await s.undoModelRestore(body.point));
            if (body.point !== undefined || typeof body.turn !== 'string' || !body.turn) throw new HttpError(400, 'Supply one turn or one undo point.');
            return send(res, 200, { restored: await s.undoFiles(String(body.turn)) });
          case 'result': {
            // The whole output behind a preview, from this session or one of its sub-agents.
            const part = findResult(s.messages, d) ?? childResult(b, d);
            if (!part) throw new HttpError(404, 'No such tool result');
            return send(res, 200, { content: fullContent(part, rt.store.blobs), display: fullDisplay(part, rt.store.blobs) });
          }
          case 'changes': {
            // One file of a turn with every line around its changes, for a view that opens the unchanged runs in
            // place; asked when one is opened, so it is not kept.
            const one = url.searchParams.get('file');
            if (d && one !== null) {
              const ch = (await s.turnChangesAsync(d)).find((x) => x.path === one);
              if (!ch) throw new HttpError(404, 'No such change');
              return send(res, 200, { ...makeDiff(ch.path, ch.before, ch.after, changeOp(ch.before, ch.after), undefined, Infinity), via: ch.via });
            }
            // Asked after every turn and status change: the snapshots are read without holding the engine's thread
            // (a command that changed 300 files held it 17 s, read file by file).
            const turns = d ? [d] : s.checkpoints.turns();
            const out: { turn: string; files: unknown[] }[] = [];
            for (const t of turns) {
              if (res.destroyed) return;
              const files: unknown[] = [];
              for (const ch of await s.turnChangesAsync(t)) {
                if (res.destroyed) return;
                files.push({ ...cachedDiff(ch.path, ch.before, ch.after), via: ch.via });
                // Other requests and the running turn get the thread between diffs.
                if (files.length % 25 === 0) await new Promise((r) => setImmediate(r));
              }
              out.push({ turn: t, files });
            }
            if (!res.destroyed) return send(res, 200, out);
            return;
          }
        }
      }
    }
    throw new HttpError(404, `No route for ${method} ${url.pathname}`);
  };
  return Object.assign(handle, { listSessions, sessionView });
}
