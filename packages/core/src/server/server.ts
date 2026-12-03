import { HttpError, MIME, CSP, readBody, scratch, send, IMAGE_TYPES, sniffType, fuzzyScore, askedPath, editorName, byteRange } from './http-protocol';
import { sessionFile, updateSessionFiles } from './session-file';
import { FileProblem, localFileName, readEditorFile, saveEditorFile, TEXT_LIMIT, validVersion } from './editor-file';
import { FileWatches } from './file-watch';
import { bundleStandaloneHtml, decodeSnapshotText, earliestBeforeBuffer } from './html-preview';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { pathToFileURL } from 'node:url';
import { scratchDir } from '../prompt/system';
import { SessionGoneError, type Runtime } from '../runtime';
import { PointUndoError } from '../agent/session';
import type { AgentEvent, ReturnedInput } from '../types';
import { updateGlobalConfig, type Pricing } from '../config/config';
import { engineNames, keyedEngines, searchCredential, searxAddress, type KeyedEngine } from '../config/search';
import { settingBasis, SettingsConflict, SettingsError, type SettingPath } from '../config/document';
import { addressView, keepSavedAddress, redactSecrets } from '../net/address';
import { folderGit } from '../prompt/env';
import { envProxy } from '../net/http';
import { TroubleBook } from './provider-state';
import { runRipgrep } from '../tools/ripgrep';
import { randomToken } from '../util/id';
import { appPath, dirExists, isInside, isWindows, toForward } from '../util/paths';
import { mediaOf, PHONE_LIMIT, runsWhenOpened } from '../util/file-kinds';
import { findBrowser, openFavillaBrowser } from '../tools/browser';
import { cleanStorage, sealView, storageView } from '../store/usage';
import { tokenStats } from '../store/token-stats';
import { importRecoveryKey, preloadDataKeys, recoveryKey } from '../store/seal';
import { RemoteLink } from '../remote/link';
import { BUILT_IN_FEED, installKind, Updater } from '../update/updater';
import { LanDoor, LAN_PORT, lanAddresses, StaticAssets } from '../remote/lan';
import { devices as remoteDevices, forgetDevice, keepLanPort, lastLanPort, newPairingCode, pcKeys } from '../remote/store';
import { b64 } from '../remote/e2e';
import { addPush, pushDevices, pushKey, removePush, sendPush, type PushKind, type PushSubscriptionJSON } from '../remote/push';
import { debug } from '../util/log';
import { lighten, lightImage, lightResult } from '../store/pack';
import { listenForBrowser } from '../net/browser-port';
import { EventJournal } from './event-journal';
import { followedSessions } from './follow';
import { SessionHeldError } from '../store/locks';
import pkg from '../../package.json';

import { configResources, configRoutes } from './routes-config';
import { sessionRoutes } from './routes-sessions';
export { byteRange } from './http-protocol';

/**
 * The relay remote control goes through unless the settings name another. A build fixes it (core/scripts/
 * build-defines.mjs); a build that names none has none, and remote control waits for the user's own relay.
 */
const DEFAULT_RELAY = process.env.FAVILLA_DEFAULT_RELAY ?? '';
/** Touched within two minutes, the computer has its user at it: no phone is notified. */
const AT_COMPUTER_S = 120;
/** A connected phone that said this recently that it has Favilla in view needs no notification. */
const LOOKING_MS = 45_000;

export interface ServerOptions {
  runtime: Runtime;
  host?: string;
  port?: number;
  token?: string;
  /** Built web UI to serve; API only when absent. */
  webDir?: string;
  allowHosts?: string[];
  /** Native folder picker (desktop app). */
  pickFolder?: () => Promise<string | null>;
  openExternal?: (url: string) => void;
  version?: string;
  /** Seconds since the user last touched this computer (the desktop app): phones are not notified while they are at it. */
  idleSeconds?: () => number;
}

export interface ServerHandle {
  url: string;
  port: number;
  token: string;
  close(): Promise<void>;
}

export async function startServer(opts: ServerOptions): Promise<ServerHandle> {
  const rt = opts.runtime;
  let keysLoading = preloadDataKeys();
  void keysLoading?.then(() => { keysLoading = undefined; });
  const token = opts.token ?? randomToken(24);
  const host = opts.host ?? '127.0.0.1';
  const opening = new Set<Promise<unknown>>();
  let closed = false;
  type WindowScope = { id: string; version: number; active?: string };
  type EventFeed = { res: http.ServerResponse; session?: string; window?: WindowScope; watches?: FileWatches; watchRequest?: symbol; detach(): void };
  const sse = new Set<EventFeed>();
  const windows = new Map<string, EventFeed>();
  let journal: EventJournal | undefined;
  const fileCache = new Map<string, { at: number; files: string[] }>();
  const scans = new Map<string, Promise<string[]>>();
  const projectNames = new WeakMap<string[], Map<string, { file: string; others: number }>>();
  let port = 0;

  function writeEvent(client: EventFeed, chunk: string): boolean {
    const { res } = client;
    if (!res.destroyed && !res.writableEnded) {
      try {
        res.write(chunk);
        return true;
      } catch { /* This connection can no longer receive events. */ }
    }
    client.detach();
    res.destroy();
    return false;
  }

  const broadcast = (event: unknown, session?: string, scoped = false, replay = event) => {
    if (!sse.size && !journal) return;
    const line = `data: ${JSON.stringify(event)}\n\n`;
    const frame = journal?.append(replay === event ? line : `data: ${JSON.stringify(replay)}\n\n`, scoped ? session : undefined);
    for (const c of sse) {
      if (c.window) {
        if (!scoped || session === c.window.active) writeEvent(c, replay === event ? frame!.wire : `id: ${frame!.id}\n${line}`);
      } else if (!c.session || !session || c.session === session) writeEvent(c, line);
    }
  };

  let announcedDiscovery = rt.catalog.discoveryRevision;
  const publishDiscovery = () => {
    if (closed || rt.catalog.discoveryRevision === announcedDiscovery) return;
    announcedDiscovery = rt.catalog.discoveryRevision;
    broadcast({ type: 'server.config' });
  };
  let discoveryCheck: NodeJS.Immediate | undefined;
  const checkDiscovery = () => {
    if (discoveryCheck || closed) return;
    discoveryCheck = setImmediate(() => {
      discoveryCheck = undefined;
      if (!closed) void rt.catalog.discoverAll(false, publishDiscovery).then(publishDiscovery).catch(() => {});
    });
  };

  // The UI gets images as links and long outputs as previews: a long session stays light in the window.
  const blobUrl = (id: string) => `/api/blob/${id}`;
  const lightReturned = (items: ReturnedInput[]) => items.map(p => ({ ...p, images: p.images.map(img => lightImage(img, rt.store.blobs, blobUrl)) }));
  const lightEvent = (e: AgentEvent): AgentEvent => {
    switch (e.type) {
      case 'queue':
        return e.returned ? { ...e, returned: lightReturned(e.returned) } : e;
      case 'message.added':
      case 'message.updated':
        return { ...e, message: lighten(e.message, rt.store.blobs, blobUrl) };
      case 'tool.end':
        return { ...e, result: lightResult(e.result, rt.store.blobs, blobUrl) };
      case 'subagent':
        return { ...e, event: lightEvent(e.event) };
      default:
        return e;
    }
  };
  const unsubscribe = rt.subscribe((e) => {
    if (e.type === 'message.added') {
      const live = rt.live.get(e.sessionId);
      if (live) updateSessionFiles(live.messages);
    }
    if (sse.size || journal) {
      const event = lightEvent(e);
      // Returned input is replayed from the session's unread queue, including after the ring wraps.
      const replay = event.type === 'queue' && event.returned ? { ...event, returned: undefined } : event;
      broadcast(event, e.sessionId, e.type === 'stream.text' || e.type === 'stream.reasoning', replay);
    }
    notifyPhones(e);
    noteTrouble(e);
  });

  const unsubscribeSettings = rt.subscribeSettings((notice) => broadcast({ type: 'server.settings', notice }));

  // Newer versions, from the feed this build names (none in a build from source): the page shows an update button.
  const updater = new Updater({
    version: opts.version ?? pkg.version,
    feed: BUILT_IN_FEED,
    install: installKind(),
    cacheFile: appPath('update.json'),
    enabled: () => rt.config.updates?.check !== false,
    proxy: () => rt.config.proxy || envProxy() || false,
  });
  // Each change carries the whole view (a few hundred bytes, once a second at most while downloading): no request back.
  const unsubscribeUpdate = updater.onChange(() => broadcast({ type: 'server.update', update: updater.view() }));
  updater.start();

  const allowedHost = (h: string | undefined) => {
    if (!h) return false;
    const allowed = [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`, ...(opts.allowHosts ?? [])];
    return allowed.includes(h);
  };

  // Named by port: cookies are shared by every port of a host, and two Favilla servers must not sign each other out.
  const cookieName = () => `favilla_token_${port}`;

  // Remote control while the settings have it on (global config only, never a project's): one link out to the relay,
  // and a door for phones on the same network (lan.ts), each when it is set.
  let link: RemoteLink | null = null;
  let door: LanDoor | null = null;
  let doorAsked: number | undefined;
  const relayOf = () => (rt.config.remote?.relay || DEFAULT_RELAY).replace(/\/+$/, '');
  const lanOn = () => !!rt.config.remote?.enabled && rt.config.remote?.lan !== false && port > 0;
  // A port set in the settings, or none: then the one the door last opened on, so paired phones find it again.
  const lanPortSet = () => {
    const p = rt.config.remote?.lanPort;
    return typeof p === 'number' && Number.isInteger(p) && p >= 1024 && p <= 65535 ? p : undefined;
  };
  const syncRemote = () => {
    const want = !!rt.config.remote?.enabled && port > 0 && (!!relayOf() || lanOn());
    if (link && (!want || link.relay !== relayOf())) {
      link.stop();
      link = null;
    }
    if (want && !link) {
      link = new RemoteLink({ relay: relayOf(), port, token, proxy: rt.config.proxy || envProxy() || false, onState: () => broadcast({ type: 'server.remote' }) });
      link.start();
    }
    if (door && (!lanOn() || doorAsked !== lanPortSet())) {
      door.stop();
      door = null;
    }
    if (lanOn() && !door) {
      doorAsked = lanPortSet();
      const opened = (door = new LanDoor({
        webDir: opts.webDir,
        port: doorAsked ?? lastLanPort() ?? LAN_PORT,
        host: process.env.FAVILLA_LAN_HOST || undefined,
        pcId: async () => (await pcKeys()).id,
        link: () => link,
        onState: () => {
          if (opened.state === 'open') void pcKeys().then(() => keepLanPort(opened.port), () => {});
          broadcast({ type: 'server.remote' });
        },
      }));
      void opened.start();
    }
  };
  const remoteView = async () => {
    if (keysLoading) await keysLoading;
    const k = await pcKeys();
    const online = new Set(link?.connected() ?? []);
    const notified = new Set(pushDevices());
    const relay = addressView(relayOf(), true);
    return {
      basis: settingBasis(rt.globalSettings, ['enabled', 'relay', 'awake', 'lan'].map((k) => ['remote', k])),
      enabled: !!rt.config.remote?.enabled,
      awake: !!rt.config.remote?.awake,
      lan: rt.config.remote?.lan !== false,
      lanState: door?.state ?? 'off',
      lanError: door?.error,
      lanPort: door?.port ?? 0,
      lanAddresses: door?.state === 'open' ? lanAddresses() : [],
      relay: relay.address,
      relaySet: addressView(rt.config.remote?.relay ?? '', true).address,
      relayDefault: DEFAULT_RELAY,
      state: link?.state ?? 'off',
      error: redactSecrets(link?.error, [...relay.hidden, ...addressView(rt.config.proxy ?? '', true).hidden]),
      pc: k.id,
      devices: remoteDevices().map(({ pub: _pub, passkey, browsers, ...d }) => ({
        ...d,
        passkey: !!passkey,
        browsers: browsers ? [...new Set(browsers.map((b) => b.label).filter(Boolean))] : [],
        online: online.has(d.id),
        notify: notified.has(d.id),
      })),
    };
  };

  // How each provider's last model request failed, for the settings and the model picker to say.
  const trouble = new TroubleBook();
  const noteTrouble = (e: AgentEvent) => {
    if (e.type !== 'turn.end' && (e.type !== 'stream.end' || trouble.empty)) return;
    const provider = rt.live.get(e.sessionId)?.modelInfo.provider;
    if (!provider) return;
    const changed = e.type === 'stream.end' ? trouble.noteReply(provider) : trouble.noteTurn(provider, e.reason, e.errorKind);
    if (changed) broadcast({ type: 'server.config' });
  };

  // Phones that asked for notifications hear when work ends or waits for an answer: not while the user is at this
  // computer (it shows its own), not on a phone that has Favilla open, and once a session and kind in 15 seconds.
  const viewing = new Map<string, number>();
  const lastPush = new Map<string, number>();
  const notifyPhones = (e: AgentEvent) => {
    if (!rt.config.remote?.enabled) return;
    const kind: PushKind | null =
      e.type === 'turn.end'
        ? e.reason === 'done'
          ? 'done'
          : e.reason === 'max_steps'
            ? 'limit'
            : e.reason === 'aborted'
              ? null
              : 'failed'
        : e.type === 'permission.request' || e.type === 'question.request' || e.type === 'plan.request'
          ? 'ask'
          : null;
    if (!kind) return;
    const meta = rt.live.get(e.sessionId)?.meta ?? rt.store.metaOf(e.sessionId);
    if (!meta || meta.parentId || (opts.idleSeconds && opts.idleSeconds() < AT_COMPUTER_S)) return;
    const key = `${e.sessionId}:${kind}`;
    if (Date.now() - (lastPush.get(key) ?? 0) < 15_000) return;
    lastPush.set(key, Date.now());
    const online = new Set(link?.connected() ?? []);
    const looking = (d: string) => online.has(d) && Date.now() - (viewing.get(d) ?? 0) < LOOKING_MS;
    void sendPush(kind, e.sessionId, meta.title ?? '', { proxy: rt.config.proxy || envProxy() || false, contact: relayOf(), skip: looking }).catch((err) => debug('push', 'not sent', String(err)));
  };

  const authed = (req: http.IncomingMessage) => {
    const header = req.headers.authorization;
    if (header === `Bearer ${token}`) return true;
    const cookie = req.headers.cookie ?? '';
    return cookie.split(/;\s*/).some((c) => c === `${cookieName()}=${token}`);
  };

  // Sessions this process only reads: another process holds them, or they are in another Favilla folder.
  const followed = followedSessions(rt);

  /**
   * The file a path an answer wrote stands for: a relative path is first a file this session's tools used whose path
   * ends so, the newest first (sessionFile); then it is where it says in the project, else the project's file whose
   * path ends the most like it (a path from another checkout or machine, `store/sessions.ts`; a relative path by its
   * name alone, among the first 20,000 files listed), the nearest the root when more end so, with how many others did.
   * `searched` names the places looked in, for the answer that the file is not there. With `folders`, a folder where
   * the path says is what it stands for.
   */
  async function projectFile(raw: string, cwd: string, id: string, folders = false): Promise<{ file: string; st: fs.Stats | null; others: number; searched: string[] }> {
    let file = await askedPath(raw, cwd);
    const relative = !!raw && !/^(?:file:|[\\/]|[a-z]:[\\/])/i.test(raw);
    const live = relative && id ? rt.live.get(id) : undefined;
    const record = live ?? (relative && id ? rt.store.load(id) : undefined);
    const visited = record && await sessionFile(record.messages, cwd, raw, !!live);
    if (visited) file = visited.file;
    let st = visited?.st ?? await fs.promises.stat(file).catch(() => null);
    let others = 0;
    if (!(st?.isFile() || (folders && st?.isDirectory())) && raw) {
      const parts = relative ? [path.basename(toForward(raw))] : toForward(raw.replace(/^file:\/*/i, '')).replace(/^[a-z]:/i, '').split('/').filter((p) => p && p !== '.');
      const listed = parts.length ? await listFiles(cwd).catch(() => [] as string[]) : [];
      st = null;
      if (relative) {
        const hit = byFilename(listed, parts[0]);
        if (hit) {
          file = path.join(cwd, hit.file);
          st = await fs.promises.stat(file).catch(() => null);
          others = hit.others;
        }
      } else for (let k = 0; k < parts.length && !st; k++) {
        const tail = `/${parts.slice(k).join('/')}`.toLowerCase();
        const found = listed.filter((f) => `/${f}`.toLowerCase().endsWith(tail)).sort((x, y) => x.length - y.length);
        if (!found.length) continue;
        file = path.join(cwd, found[0]);
        st = await fs.promises.stat(file).catch(() => null);
        others = found.length - 1;
      }
    }
    const searched = [...(record ? ['session_tools'] : []), relative ? 'project_path' : 'exact_path', ...(raw ? [relative ? 'project_filename' : 'project_suffix'] : [])];
    return { file, st, others, searched };
  }

  async function listFiles(cwd: string): Promise<string[]> {
    const now = Date.now();
    const hit = fileCache.get(cwd);
    if (hit && now - hit.at < 30_000) return hit.files;
    const underway = scans.get(cwd);
    if (underway) return underway;
    // A folder may never be opened again. Drop its listing once it can no longer be served from cache.
    for (const [dir, cached] of fileCache) if (now - cached.at >= 30_000) fileCache.delete(dir);
    const scan = runRipgrep(['--files', '--hidden', '--glob', '!.git', '--glob', '!node_modules'], cwd, AbortSignal.timeout(8000), 8_000_000).then(r => {
      const files = r.stdout.split(/\r?\n/).filter(Boolean).map((f) => toForward(f));
      fileCache.set(cwd, { at: Date.now(), files });
      return files;
    }).finally(() => scans.delete(cwd));
    scans.set(cwd, scan);
    return scan;
  }

  function byFilename(files: string[], name: string) {
    let names = projectNames.get(files);
    if (!names) {
      names = new Map();
      for (const file of files.slice(0, 20_000)) {
        const key = path.posix.basename(file).toLowerCase();
        const hit = names.get(key);
        if (!hit) names.set(key, { file, others: 0 });
        else {
          hit.others++;
          if (file.length < hit.file.length) hit.file = file;
        }
      }
      projectNames.set(files, names);
    }
    return names.get(name.toLowerCase());
  }

  function listDirs(dir: string): { path: string; parent: string | null; dirs: { name: string; path: string }[]; roots: { name: string; path: string }[] } {
    const roots: { name: string; path: string }[] = [{ name: 'Home', path: os.homedir() }];
    if (isWindows) for (const letter of 'CDEFGHIJ') if (dirExists(`${letter}:\\`)) roots.push({ name: `${letter}:`, path: `${letter}:\\` });
    const target = dir && dirExists(dir) ? path.resolve(dir) : os.homedir();
    let dirs: { name: string; path: string }[] = [];
    try {
      dirs = fs
        .readdirSync(target, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith('$') && e.name !== 'System Volume Information')
        .map((e) => ({ name: e.name, path: path.join(target, e.name) }))
        .sort((a, b) => Number(a.name.startsWith('.')) - Number(b.name.startsWith('.')) || a.name.localeCompare(b.name));
    } catch {
      /* unreadable folder */
    }
    const parent = path.dirname(target) === target ? null : path.dirname(target);
    return { path: target, parent, dirs, roots };
  }

  /** Blobs are named by their content, so the browser may keep them for good. */
  function sendBlob(res: http.ServerResponse, id: string): void {
    const data = rt.store.blobs.get(id);
    if (!data) throw new HttpError(404, 'No such blob');
    res.writeHead(200, { 'Content-Type': sniffType(data), 'Content-Length': data.length, 'Cache-Control': 'private, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' });
    res.end(data);
  }

  const projectOf = async (id: string, remote: boolean) => {
    const live = rt.live.get(id);
    if (live) return live.meta.cwd;
    if (keysLoading) await keysLoading;
    const meta = rt.store.metaOf(id);
    if (!meta && remote) throw new HttpError(403, 'A session is required');
    return meta?.cwd ?? rt.cwd;
  };

  /**
   * The rule a file is read by for the phone, and for every window's media view: in the session's folder or its
   * scratch folder, or named in the session itself (its messages, its tools' results, a picture's source). The file
   * is judged where it really is, past every link on the way, so a folder linked out of the project leads only to
   * files the session named there. A link asked for itself is refused, wherever it points: what is read is a file,
   * never a pointer to one. `file` has been through askedPath, so it is no share, device or stream.
   */
  async function remoteFile(file: string, cwd: string, id: string): Promise<string> {
    const own = await fs.promises.lstat(file).catch(() => null);
    if (!own) throw new HttpError(404, 'No such file');
    if (own.isSymbolicLink()) throw new HttpError(403, 'Links are not followed');
    const real = await fs.promises.realpath(file).catch(() => null);
    if (!real) throw new HttpError(404, 'No such file');
    for (const dir of [cwd, scratchDir(cwd)]) {
      const root = await fs.promises.realpath(dir).catch(() => null);
      if (root && isInside(root, real)) return real;
    }
    const forms = [real, toForward(real), pathToFileURL(real).href, toForward(path.relative(cwd, real))];
    const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const mention = new RegExp(`(?:^|[\\s"'\\x60(<])(?:${forms.filter(Boolean).map(escape).join('|')})(?=$|[\\s"'\u0060)>]|:\\d+\\b|#L\\d+\\b|[.,!?](?:\\s|$))`, isWindows ? 'i' : '');
    const session = id ? (rt.live.get(id) ?? rt.store.load(id)) : null;
    if (session?.messages.some((m) => m.parts.some((p) =>
      p.type === 'text' ? mention.test(p.text) : p.type === 'tool_result' ? mention.test(p.content) :
      p.type === 'image' && !!p.sourcePath && mention.test(p.sourcePath)))) return real;
    throw new HttpError(403, 'File is outside this session');
  }

  const configApi = configRoutes(opts, trouble, broadcast, checkDiscovery, publishDiscovery, () => keysLoading);
  const sessionApi = sessionRoutes(rt, followed, opening, () => closed, () => keysLoading, blobUrl, lightReturned);

  async function api(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
    const parts = url.pathname.split('/').filter(Boolean).slice(1);
    const method = req.method ?? 'GET';
    const [a, b, c, d] = parts;

    if (a === 'events' && b && method === 'PUT') {
      const body = await readBody(req);
      const client = windows.get(b);
      const scope = client?.window;
      if (!client || !scope || !Number.isSafeInteger(body.version) || body.version < 0) {
        res.writeHead(404).end();
        return;
      }
      if (body.version > scope.version) {
        if (scope.active !== body.session) {
          client.watchRequest = undefined;
          client.watches?.close();
          client.watches = undefined;
        }
        scope.version = body.version;
        scope.active = typeof body.session === 'string' ? body.session : undefined;
        const draft = scope.active ? rt.live.get(scope.active)?.liveState().draft : null;
        // The snapshot and all following pieces are ordered on the same connection.
        writeEvent(client, `event: draft\ndata: ${JSON.stringify({ version: scope.version, session: scope.active, draft: draft ?? null })}\n\n`);
      }
      res.writeHead(204).end();
      return;
    }

    if (a === 'events' && !b && method === 'GET') {
      const id = url.searchParams.get('window');
      const version = Number(url.searchParams.get('scope'));
      const window: WindowScope | undefined = id && /^[a-f0-9]{32}$/.test(id) && Number.isSafeInteger(version) && version >= 0
        ? { id, version, active: url.searchParams.get('active') || undefined }
        : undefined;
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no', ...(window ? { 'X-Favilla-Event-Replay': '1' } : {}) });
      const ping = setInterval(() => {
        // Opening the picker reads window state without a request. Keep it current while a window is connected.
        if (writeEvent(client, ': ping\n\n') && window && windows.values().next().value === client) checkDiscovery();
      }, 15_000);
      const client: EventFeed = {
        res, session: url.searchParams.get('session') ?? undefined, window,
        detach() {
          client.watches?.close();
          clearInterval(ping);
          sse.delete(client);
          if (window && windows.get(window.id) === client) windows.delete(window.id);
        },
      };
      res.once('close', client.detach);
      res.once('error', () => { client.detach(); res.destroy(); });
      if (!writeEvent(client, 'retry: 1500\n\n')) return;
      if (window) {
        journal ??= new EventJournal(randomToken(8));
        const active = window.active ? rt.live.get(window.active) : undefined;
        const missed = !window.active || active ? journal.since(url.searchParams.get('after'), window.active) : undefined;
        if (!writeEvent(client, 'event: replay\ndata: {}\n\n')) return;
        for (const f of missed ?? []) if (!writeEvent(client, f.wire)) return;
        const returned = active?.unreadInputs();
        if (returned?.length && !writeEvent(client, `data: ${JSON.stringify({ type: 'queue', sessionId: active!.id, items: active!.queued, returned: lightReturned(returned) })}\n\n`)) return;
        if (!writeEvent(client, `id: ${journal.cursor}\nevent: ready\ndata: ${JSON.stringify({ resumed: missed !== undefined })}\n\n`)) return;
        const previous = windows.get(window.id);
        if (previous) {
          previous.detach();
          previous.res.end();
        }
        windows.set(window.id, client);
      }
      sse.add(client);
      return;
    }

    if (a === 'search' && (!b || b === 'test') && !c) {
      if (req.headers['x-favilla-device'] !== undefined) throw new HttpError(403, 'Local settings only.');
      rt.refreshSettings();
      const fields = [...keyedEngines.map(name => `${name}Key`), 'searxng', 'engines'];
      const view = () => ({
        keys: Object.fromEntries(keyedEngines.map(name => {
          const { configured, source, env } = searchCredential(rt.config.search, name);
          return [name, { configured, source, env }];
        })),
        searxng: addressView(searxAddress(rt.config.search), true).address,
        engines: rt.config.search?.engines ?? [],
        basis: settingBasis(rt.globalSettings, fields.map(k => ['search', k])),
      });
      if (!b && method === 'GET') return send(res, 200, view());
      if ((!b && method === 'PUT') || (b === 'test' && method === 'POST')) {
        // A paid probe needs the signed-in local page, not a bearer-only API client or remote device.
        if (b && (req.headers.origin !== url.origin || !req.headers.cookie?.split(/;\s*/).includes(`${cookieName()}=${token}`)))
          throw new HttpError(403, 'Use the local settings page.');
        const body = await readBody(req, 32 * 1024);
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Expected search settings.');
        const cleanKey = (value: unknown) => {
          if (value === null || value === '') return undefined;
          if (typeof value !== 'string' || !/^[!-~]{0,4096}$/.test(value.trim())) throw new HttpError(400, 'Invalid search key.');
          return value.trim() || undefined;
        };
        if (b) {
          if (!keyedEngines.includes(body.engine) || Object.keys(body).some(k => k !== 'engine' && k !== 'key')) throw new HttpError(400, 'Expected a keyed search engine and optional key.');
          const engine: KeyedEngine = body.engine;
          const key = 'key' in body ? cleanKey(body.key) : searchCredential(rt.config.search, engine).value;
          const { testSearchKey } = await import('../tools/websearch');
          return send(res, 200, await testSearchKey(engine, key, rt.config.proxy ?? envProxy() ?? false));
        }
        const edits: [SettingPath, unknown][] = [];
        for (const [field, raw] of Object.entries(body)) {
          if (field === 'basis') continue;
          if (!fields.includes(field)) throw new HttpError(400, 'Unknown search setting.');
          let value: unknown;
          if (field === 'engines') {
            if (raw != null && raw !== '') {
              if (!Array.isArray(raw) || raw.some(n => !engineNames.includes(n))) throw new HttpError(400, 'Invalid search engine list.');
              if (raw.length) value = [...new Set(raw)];
            }
          } else if (field === 'searxng') {
            if (raw !== null && typeof raw !== 'string') throw new HttpError(400, 'Invalid SearXNG address.');
            if (raw?.trim()) {
              const address = URL.parse(raw.trim());
              if (!address || !['http:', 'https:'].includes(address.protocol) || address.username || address.password || address.search || address.hash) throw new HttpError(400, 'Expected an HTTP or HTTPS base address without credentials, query or fragment.');
              value = raw.trim();
            }
          } else value = cleanKey(raw);
          edits.push([['search', field], value]);
        }
        updateGlobalConfig({}, edits, body.basis);
        if (!rt.reload()) throw new HttpError(409, 'Saved globally, but the running settings could not be reloaded.');
        broadcast({ type: 'server.config' });
        return send(res, 200, view());
      }
    }

    if (method === 'GET' && ['bootstrap', 'info', 'mcp', 'providers', 'mail', 'remote', 'storage'].includes(a)) rt.refreshSettings();
    if (a === 'bootstrap' && !b && method === 'GET') {
      if (keysLoading) await keysLoading;
      const cwd = url.searchParams.get('cwd') ?? undefined;
      const limit = url.searchParams.get('limit');
      const wantSession = (url.searchParams.get('session') ?? '').trim();
      const infoPromise = configApi.infoView();
      const providers = configApi.providersView();
      const sessions = sessionApi.listSessions(cwd, limit);
      const canOpen = Boolean(wantSession && sessions.some((s) => s.id === wantSession));
      const [info, session] = await Promise.all([
        infoPromise,
        canOpen ? sessionApi.sessionView(wantSession).catch(() => null) : Promise.resolve(null),
      ]);
      return send(res, 200, { info, providers, sessions, session });
    }
    if (configResources.has(a)) return configApi(req, res, url, parts);
    if (a === 'sessions' || a === 'folders') return sessionApi(req, res, url, parts);

    if (a === 'blob' && b && method === 'GET') {
      if (keysLoading) await keysLoading;
      const home = url.searchParams.get('home');
      if (home !== null) {
        const data = followed.home(Number(home))?.store.blobs.get(b);
        if (!data) throw new HttpError(404, 'No such blob');
        res.writeHead(200, { 'Content-Type': sniffType(data), 'Content-Length': data.length, 'Cache-Control': 'private, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' });
        return void res.end(data);
      }
      return sendBlob(res, b);
    }
    if (a === 'image' && method === 'GET') {
      // A picture an answer shows by its path on this computer (![icon](design/icon.png)): a relative path is the
      // session's project's. Pictures only, read without holding up the thread.
      const id = url.searchParams.get('session') ?? '';
      const raw = (url.searchParams.get('path') ?? '').trim();
      // A picture a tool showed the model, by the short name its result gave it (![the page](pic:3f9a2c1b7d4e)): kept
      // in the blob store, and served only when it is a picture.
      const pic = /^pic:([0-9a-f]{12,40})$/i.exec(raw);
      if (pic) {
        const blob = rt.store.blobs.find(pic[1].toLowerCase());
        if (blob && keysLoading) await keysLoading;
        const data = blob ? rt.store.blobs.get(blob) : null;
        if (!blob || !data) throw new HttpError(404, 'No such picture');
        if (!sniffType(data).startsWith('image/')) throw new HttpError(415, 'Not a picture');
        return sendBlob(res, blob);
      }
      const remote = req.headers['x-favilla-device'] !== undefined;
      const cwd = await projectOf(id, remote);
      const asked = await askedPath(raw, cwd);
      const file = remote ? await remoteFile(asked, cwd, id) : asked;
      const type = IMAGE_TYPES[path.extname(file).toLowerCase()];
      if (!type) throw new HttpError(415, 'Not a picture');
      const st = await fs.promises.stat(file).catch(() => null);
      if (!st?.isFile()) throw new HttpError(404, 'No such picture');
      if (st.size > 30 * 1024 * 1024) throw new HttpError(413, 'Picture too large');
      const data = await fs.promises.readFile(file);
      // A picture opened on its own must not run as part of the app (an SVG can hold scripts).
      res.writeHead(200, { 'Content-Type': type, 'Content-Length': data.length, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox" });
      res.end(data);
      return;
    }
    if ((a === 'file' || a === 'file-watch') && !b && method === 'PUT') {
      const body = await readBody(req, a === 'file' ? TEXT_LIMIT * 6 + 65536 : 256 * 1024);
      const id = body?.session;
      if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(id)) throw new HttpError(400, 'A session is required');
      const cwd = await projectOf(id, true);
      if (a === 'file-watch') {
        const client = windows.get(body.window);
        if (!client || client.window?.active !== id) throw new HttpError(409, 'Open the session event stream first');
        if (!Array.isArray(body.paths) || body.paths.some((p: unknown) => typeof p !== 'string')) throw new HttpError(400, 'Expected file paths');
        if (body.paths.length > 32) throw new HttpError(413, 'Too many watched files');
        const request = client.watchRequest = Symbol();
        const paths = [...new Set<string>(await Promise.all(body.paths.map(async (p: string) => {
          editorName(p);
          const real = await remoteFile(await askedPath(p, cwd), cwd, id);
          localFileName(real);
          if (!(await fs.promises.stat(real)).isFile()) throw new HttpError(400, 'Expected a regular file');
          return real;
        })))];
        if (windows.get(body.window) !== client || client.watchRequest !== request) throw new HttpError(409, 'Window changed');
        const count = [...windows.values()].reduce((n, c) => n + (c === client ? 0 : c.watches?.paths.length ?? 0), paths.length);
        if (count > 128) throw new HttpError(429, 'Too many watched files');
        const watches = paths.length ? new FileWatches(paths, (file, version) => writeEvent(client, `data: ${JSON.stringify({ type: 'file.changed', sessionId: id, path: file, version })}\n\n`)) : undefined;
        client.watches?.close();
        client.watches = watches;
        return send(res, 200, { paths });
      }
      if (typeof body.path !== 'string' || !validVersion(body.version)) throw new HttpError(400, 'Expected a path and the version read when opening it');
      editorName(body.path);
      const file = await askedPath(body.path, cwd);
      rt.assertWritable(id);
      const session = await rt.get(id);
      rt.assertWritable(id);
      const saved = await saveEditorFile(file, [cwd, scratchDir(cwd)], body.version, body.content);
      session.fileSaved(saved.path, Date.now());
      return send(res, 200, saved);
    }
    if (a === 'file' && method === 'GET') {
      // A file an answer names (`src/store.ts:42`, a path in full, or its name alone), for the app's file view: a
      // relative path is the session's project's. Text only, up to 2 MB; with `stat`, where it is and nothing more.
      const id = url.searchParams.get('session') ?? '';
      const raw = (url.searchParams.get('path') ?? '').trim();
      const remote = req.headers['x-favilla-device'] !== undefined;
      const cwd = await projectOf(id, remote);
      editorName(raw);
      const { st, others, searched, ...found } = await projectFile(raw, cwd, id);
      if (!st?.isFile()) return send(res, 404, { error: 'No such file', code: 'file_not_found', path: raw, cwd, searched });
      let file = found.file;
      if (remote) file = await remoteFile(file, cwd, id);
      const where = { path: file, relative: toForward(path.relative(cwd, file)), cwd, others };
      if (url.searchParams.has('stat')) return send(res, 200, where);
      const real = remote ? file : await fs.promises.realpath(file);
      // The editor opens only files on this computer, wherever the path led, as it saves only them (writableFile): even
      // for a session whose own folder is on another computer, which the media route still reads.
      localFileName(real);
      const loaded = await readEditorFile(real);
      const isHtml = /\.html?$/i.test(real);
      const roots = [cwd, scratchDir(cwd), path.dirname(real)];
      if (url.searchParams.has('preview') && isHtml) {
        const previewHtml = await bundleStandaloneHtml(real, loaded.content, roots);
        const beforeBuf = await earliestBeforeBuffer(rt, id, real, cwd);
        const beforeHtml = beforeBuf ? await bundleStandaloneHtml(real, decodeSnapshotText(beforeBuf), roots) : null;
        return send(res, 200, { previewHtml, beforeHtml });
      }
      const hasBefore = isHtml ? Boolean(await earliestBeforeBuffer(rt, id, real, cwd)) : false;
      return send(res, 200, { ...where, path: real, ...loaded, hasBefore });
    }
    if (a === 'media' && method === 'GET') {
      // A file an answer names that the page shows or plays itself (a picture, a video, a sound, a PDF), or describes
      // when it cannot: read under the phone's rule from every window (remoteFile), and sent in the ranges a player
      // asks for, so a long video is never read whole. With `stat`, what the file is and nothing of what is in it.
      const id = url.searchParams.get('session') ?? '';
      const raw = (url.searchParams.get('path') ?? '').trim();
      const remote = req.headers['x-favilla-device'] !== undefined;
      const cwd = await projectOf(id, remote);
      const found = await projectFile(raw, cwd, id, true);
      if (!found.st) return send(res, 404, { error: 'No such file', code: 'file_not_found', path: raw, cwd, searched: found.searched });
      const file = await remoteFile(found.file, cwd, id);
      const st = await fs.promises.stat(file);
      const media = st.isFile() ? mediaOf(file) : undefined;
      if (url.searchParams.has('stat')) {
        const hasBefore = media?.kind === 'image' ? Boolean(await earliestBeforeBuffer(rt, id, file, cwd)) : false;
        return send(res, 200, {
          path: file,
          relative: toForward(path.relative(cwd, file)),
          kind: st.isDirectory() ? 'folder' : (media?.kind ?? 'other'),
          type: media?.type ?? '',
          size: st.isFile() ? st.size : 0,
          modified: st.mtimeMs,
          // Whether the desktop app may hand it to the program the system has for it: never one the system would run.
          opens: !runsWhenOpened(file),
          others: found.others,
          hasBefore,
        });
      }
      if (!st.isFile()) throw new HttpError(404, 'No such file');
      if (!media) throw new HttpError(415, 'Not a file the app shows');
      if (url.searchParams.has('before')) {
        if (media.kind !== 'image') throw new HttpError(415, 'Before snapshot only supported for pictures');
        const beforeBuf = await earliestBeforeBuffer(rt, id, file, cwd);
        if (!beforeBuf) throw new HttpError(404, 'No earlier snapshot in this session');
        if (remote && beforeBuf.length > PHONE_LIMIT) throw new HttpError(413, 'Too large to send to the phone');
        res.writeHead(200, {
          'Content-Type': sniffType(beforeBuf) || media.type,
          'Content-Length': beforeBuf.length,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        });
        res.end(beforeBuf);
        return;
      }
      // Over the phone's channel a reply travels whole, in one message: no more than a picture may be.
      if (remote && st.size > PHONE_LIMIT) throw new HttpError(413, 'Too large to send to the phone');
      const tag = `"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"`;
      const head: http.OutgoingHttpHeaders = {
        'Content-Type': media.type,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-cache',
        ETag: tag,
        'Last-Modified': st.mtime.toUTCString(),
        'X-Content-Type-Options': 'nosniff',
        // Opened on its own, a file must not run as part of the app (an SVG can hold scripts).
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      };
      if (req.headers['if-none-match'] === tag) return void res.writeHead(304, head).end();
      // A range asked for a version of the file that is no longer there is answered with the whole file.
      const ifRange = req.headers['if-range'];
      const range = ifRange && ifRange !== tag ? 'whole' : byteRange(req.headers.range, st.size);
      if (range === 'none') return void res.writeHead(416, { ...head, 'Content-Range': `bytes */${st.size}` }).end();
      const [start, end] = range === 'whole' ? [0, st.size - 1] : range;
      res.writeHead(range === 'whole' ? 200 : 206, {
        ...head,
        'Content-Length': Math.max(0, end - start + 1),
        ...(range === 'whole' ? {} : { 'Content-Range': `bytes ${start}-${end}/${st.size}` }),
      });
      if (end < start) return void res.end();
      const stream = fs.createReadStream(file, { start, end });
      stream.on('error', () => res.destroy());
      res.on('close', () => stream.destroy());
      stream.pipe(res);
      return;
    }
    if (a === 'browser' && b === 'open' && method === 'POST') {
      // Favilla's browser for the user to sign in to sites; the agent's sessions attach to it. Signing in there is
      // only of use when sessions keep that profile, so a fresh-profile setting moves to keeping logins.
      const exe = findBrowser(rt.config.browserPath);
      if (!exe) throw new HttpError(404, 'No Chrome, Chromium or Edge was found (Settings > Tools sets its path).');
      if (!rt.config.browser?.visible && !rt.config.browser?.keepLogins) {
        updateGlobalConfig({ 'browser.keepLogins': true }, []);
        rt.reload();
        broadcast({ type: 'server.config' });
      }
      const how = await openFavillaBrowser(exe, appPath('browser-profile'));
      return send(res, 200, { ok: how === 'opened' || how === 'started', how });
    }

    if (a === 'warmup' && method === 'POST') {
      return send(res, 200, { ok: true, ...await rt.warmup(await readBody(req)) });
    }

    if (a === 'files' && method === 'GET') {
      const cwd = url.searchParams.get('cwd') || rt.cwd;
      const q = url.searchParams.get('q') ?? '';
      const files = await listFiles(cwd);
      const ranked = files
        .map((f) => ({ f, s: fuzzyScore(f, q) }))
        .filter((x) => x.s >= 0)
        .sort((x, y) => y.s - x.s)
        .slice(0, 40)
        .map((x) => x.f);
      return send(res, 200, ranked);
    }

    // The folder's branch and its uncommitted files, for the welcome page; null outside a repository.
    if (a === 'git' && method === 'GET') {
      const cwd = url.searchParams.get('cwd') || rt.cwd;
      return send(res, 200, dirExists(cwd) ? await folderGit(cwd) : null);
    }

    if (a === 'fs' && method === 'GET') return send(res, 200, listDirs(url.searchParams.get('path') ?? ''));
    if (a === 'pick-folder' && method === 'POST') {
      if (!opts.pickFolder) throw new HttpError(404, 'No native folder picker');
      return send(res, 200, { path: await opts.pickFolder() });
    }
    if (a === 'notify') {
      // A phone's notifications: the key it subscribes with, its subscription, and whether it has Favilla in view. The
      // link names the phone (X-Favilla-Device); the window on this computer has none of its own.
      const device = typeof req.headers['x-favilla-device'] === 'string' ? req.headers['x-favilla-device'] : '';
      if (!b && method === 'GET') {
        if (keysLoading) await keysLoading;
        return send(res, 200, { key: pushKey(), on: !!device && pushDevices().includes(device) });
      }
      if (method === 'POST') {
        if (!device) throw new HttpError(400, 'Notifications are set up on the phone.');
        const body = await readBody(req);
        if (b === 'subscribe') {
          const kinds: PushKind[] = ['done', 'limit', 'failed', 'ask'];
          const words = (body.words ?? {}) as Record<string, unknown>;
          if (!kinds.every((k) => typeof words[k] === 'string')) throw new HttpError(400, 'The words of each notification are missing.');
          if (keysLoading) await keysLoading;
          addPush(device, body.sub as PushSubscriptionJSON, Object.fromEntries(kinds.map((k) => [k, String(words[k]).slice(0, 80)])) as Record<PushKind, string>);
          return send(res, 200, { on: true });
        }
        if (b === 'unsubscribe') {
          if (keysLoading) await keysLoading;
          removePush(device);
          return send(res, 200, { on: false });
        }
        if (b === 'visible') {
          if (body.visible) viewing.set(device, Date.now());
          else viewing.delete(device);
          return send(res, 200, {});
        }
      }
    }
    if (a === 'remote') {
      // Settings > Remote, on this computer only: the link refuses these paths from a phone.
      if (!b && method === 'GET') return send(res, 200, await remoteView());
      if (method === 'POST') {
        const body = await readBody(req);
        if (b === 'enable') {
          const relay = typeof body.relay === 'string' ? body.relay.trim().replace(/\/+$/, '') : undefined;
          if (relay && !/^https:\/\/[^\s/]+$/.test(relay)) throw new HttpError(400, 'The relay is an https:// address, without a path.');
          const lan = typeof body.lan === 'boolean' ? body.lan : rt.config.remote?.lan !== false;
          if (body.on === true && !(relay ?? relayOf()) && !lan) throw new HttpError(400, 'Turn on the same network, or give the address of your relay.');
          updateGlobalConfig((current) => ({
            ...(typeof body.on === 'boolean' ? { 'remote.enabled': body.on } : {}),
            ...(typeof body.lan === 'boolean' ? { 'remote.lan': body.lan } : {}),
            ...(relay !== undefined ? { 'remote.relay': relay ? keepSavedAddress(relay, current.remote?.relay) : undefined } : {}),
            ...(typeof body.awake === 'boolean' ? { 'remote.awake': body.awake } : {}),
          }), [], body.basis);
          rt.reload();
          if (rt.config.remote?.enabled && keysLoading) await keysLoading;
          syncRemote();
          return send(res, 200, await remoteView());
        }
        if (b === 'pair') {
          // Through the relay, or straight to this computer from a phone on the same network.
          const via = body.via === 'lan' || body.via === 'relay' ? body.via : relayOf() ? 'relay' : 'lan';
          let base: string;
          if (via === 'relay') {
            if (!relayOf()) throw new HttpError(400, 'Give the address of your relay first.');
            base = addressView(relayOf(), true).address;
          } else {
            if (door?.state !== 'open') throw new HttpError(400, 'Phones on the same network cannot connect yet: turn it on above.');
            const addresses = lanAddresses().map((a) => a.address);
            const address = typeof body.address === 'string' && addresses.includes(body.address) ? body.address : addresses[0];
            if (!address) throw new HttpError(400, 'This computer is not on a local network right now.');
            base = `http://${address}:${door.port}`;
          }
          // What the phone needs, in the link's fragment: no server on the way sees it.
          if (keysLoading) await keysLoading;
          const k = await pcKeys();
          const { code, expires } = newPairingCode();
          const data = Buffer.from(JSON.stringify({ pc: k.id, kx: b64(k.kxPub), c: b64(code), n: os.hostname().slice(0, 40) })).toString('base64url');
          return send(res, 200, { url: `${base}/#pair=${data}`, expires, via });
        }
        if (b === 'forget') {
          forgetDevice(String(body.id ?? ''));
          if (keysLoading) await keysLoading;
          removePush(String(body.id ?? ''));
          link?.dropDevice(String(body.id ?? ''));
          return send(res, 200, await remoteView());
        }
      }
    }
    // Tokens by day, model and folder for Settings > Usage: counts only, never what was said.
    if (a === 'usage' && !b && method === 'GET') {
      if (keysLoading) await keysLoading;
      const from = Number(url.searchParams.get('from')) || 0;
      // Prices for replies from before the log, which did not keep what they cost: looked up once per model.
      const prices = new Map<string, Pricing | undefined>();
      const price = (provider: string, model: string) => {
        const ref = `${provider}/${model}`;
        if (!prices.has(ref)) {
          try {
            const m = rt.catalog.resolve(ref);
            prices.set(ref, m.provider === provider && m.id === model ? m.pricing : undefined);
          } catch {
            prices.set(ref, undefined);
          }
        }
        return prices.get(ref);
      };
      // A server of the user's own costs nothing per token: its models are free, not of unknown price.
      const free = (provider: string) => {
        try {
          return rt.catalog.provider(provider).local;
        } catch {
          return false;
        }
      };
      return send(res, 200, await tokenStats(rt.store, { from, tz: url.searchParams.get('tz') ?? undefined, price, free }));
    }

    if (a === 'update') {
      if (!b && method === 'GET') return send(res, 200, updater.view());
      // Asked for in the settings: checks now, with checking turned off too.
      if (b === 'check' && method === 'POST') {
        await updater.check(true, true);
        return send(res, 200, updater.view());
      }
      // The installer downloads in the background; progress and the result come as server.update events.
      if (b === 'download' && method === 'POST') {
        void updater.fetchInstaller();
        return send(res, 200, updater.view());
      }
    }
    if (a === 'storage') {
      if (keysLoading) await keysLoading;
      // What Favilla's folder holds, and making room in it (never in a project).
      if (!b && method === 'GET') return send(res, 200, { ...(await storageView(rt.store, url.searchParams.get('fresh') === '1')), seal: sealView() });
      if (b === 'clean' && method === 'POST') {
        const r = await cleanStorage(rt.store, String((await readBody(req)).what ?? ''), new Set(rt.live.keys()));
        return send(res, 200, { ...r, view: { ...(await storageView(rt.store, true)), seal: sealView() } });
      }
      // The recovery key is shown only on request, to be kept somewhere safe; taking one in never drops a key.
      if (b === 'recovery-key' && method === 'POST') return send(res, 200, { key: recoveryKey() });
      if (b === 'import-key' && method === 'POST') {
        importRecoveryKey(String((await readBody(req)).key ?? ''));
        return send(res, 200, { seal: sealView() });
      }
    }
    if (a === 'reveal' && method === 'POST') {
      // A folder shown in the system's file manager, for the page in a browser (the desktop app opens it itself).
      // Folders only: "opening" a file would run it.
      const dir = String((await readBody(req)).path ?? '');
      if (!path.isAbsolute(dir) || !dirExists(dir)) throw new HttpError(400, 'Not a folder on this computer');
      const [cmd, ...args] = isWindows ? ['explorer.exe', dir] : process.platform === 'darwin' ? ['open', dir] : ['xdg-open', dir];
      spawn(cmd, args, { detached: true, stdio: 'ignore' }).on('error', (e) => debug('reveal', 'failed', String(e))).unref();
      return send(res, 200, { ok: true });
    }

    throw new HttpError(404, `No route for ${method} ${url.pathname}`);
  }

  const assets = new StaticAssets();
  async function serveStatic(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
    const given = url.searchParams.get('token');
    if (given === token) {
      // Kept on disk (Max-Age), so a restart of the browser's network process does not sign the page out.
      res.writeHead(302, { 'Set-Cookie': `${cookieName()}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000`, Location: url.pathname });
      res.end();
      return;
    }
    if (!opts.webDir) {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Favilla server is running. The web UI is not built; run `pnpm build`.');
      return;
    }
    let rel: string;
    try {
      rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');
    } catch {
      throw new HttpError(400, 'Not a path');
    }
    let file = path.resolve(opts.webDir, rel || 'index.html');
    if (!isInside(opts.webDir, file)) throw new HttpError(403, 'Outside the web directory');
    let stat = fs.statSync(file, { throwIfNoEntry: false });
    if (!stat || stat.isDirectory()) {
      file = path.join(opts.webDir, 'index.html');
      stat = fs.statSync(file);
    }
    const ext = path.extname(file);
    const headers: Record<string, string> = { 'Content-Type': MIME[ext] ?? 'application/octet-stream', 'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff' };
    // Only the built files under assets/ carry their content's hash in their names and never change. The others keep
    // their names across versions (icon.png): kept as never changing, a window showed an old version's icon after
    // every update since (2026-11-03), so the browser asks again each time.
    headers['Cache-Control'] = ext === '.html' ? 'no-store' : isInside(path.resolve(opts.webDir, 'assets'), file) ? 'public, max-age=31536000, immutable' : 'no-cache';
    await assets.serve(req, res, file, stat, headers);
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (!allowedHost(req.headers.host)) throw new HttpError(403, 'Host not allowed');
      const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
      if (url.pathname.startsWith('/api/')) {
        if (!authed(req)) throw new HttpError(401, 'Missing or invalid token');
        const origin = req.headers.origin;
        if (origin !== undefined && req.method !== 'GET' && origin !== url.origin) throw new HttpError(403, 'Cross-origin request refused');
        await api(req, res, url);
        return;
      }
      await serveStatic(req, res, url);
    } catch (e) {
      const gone = e instanceof SessionGoneError;
      const problem = e instanceof SettingsError ? e.problem : undefined;
      const status = gone ? 410 : e instanceof HttpError || e instanceof FileProblem || e instanceof PointUndoError ? e.status : e instanceof SettingsConflict || e instanceof SessionHeldError ? 409 : problem ? 400 : 500;
      if (status === 500) debug('server', 'request failed', String((e as Error).stack ?? e));
      if (!res.headersSent) send(res, status, { error: (e as Error).message, ...(e instanceof FileProblem && e.version !== undefined ? { version: e.version } : {}), ...(problem ? { problem } : {}), ...(gone && e.replacementId ? { replacementId: e.replacementId } : {}) });
      else res.end();
    }
  });

  server.on('connection', s => s.setNoDelay?.(true));

  // A port of its own choosing is one the app's window and a browser will open; one asked for is taken as it is.
  if (opts.port) {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(opts.port, host, () => resolve());
    });
  } else await listenForBrowser(server, host);
  port = (server.address() as AddressInfo).port;
  if (keysLoading && rt.config.remote?.enabled) {
    void keysLoading.then(() => { if (!closed) syncRemote(); });
  } else syncRemote();
  checkDiscovery();
  // models.dev, fetched again every few days: new thinking levels and windows reach open sessions and the pickers.
  void rt.catalog.refreshRegistry().then((changed) => {
    if (closed || !changed) return;
    rt.reload();
    broadcast({ type: 'server.config' });
  });
  // Start MCP servers now, so the first session does not wait for them and settings can show their state.
  rt.mcp
    .start()
    .then(() => broadcast({ type: 'server.config' }))
    .catch(() => {});
  const shownHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  return {
    url: `http://${shownHost}:${port}/`,
    port,
    token,
    close: async () => {
      await new Promise<void>((resolve) => {
        closed = true;
        clearImmediate(discoveryCheck);
        followed.close();
        unsubscribe();
        unsubscribeSettings();
        unsubscribeUpdate();
        updater.stop();
        link?.stop();
        door?.stop();
        for (const c of sse) {
          c.detach();
          c.res.end();
        }
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
      await Promise.allSettled(opening);
    },
  };
}
