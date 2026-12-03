import type { SettingBasis } from '@favilla/core/types';
import { fill, resolveLang, translate } from './i18n';
import { errorText } from './format';
import { notifyAway } from './notify';
import { composerDraft, editComposerDraft, moveComposerDraft } from './composer-draft';
import { takePasted, typedPart } from '@favilla/core/prompt/attached';
import { ApiError, api, connectEvents, pictureData, type ServerEvent } from './api';
import { remoteMode } from './remote';
import { anyHandsOn, whenAllRest } from './hands';
import type { SessionMeta, ShellJobRun } from '@favilla/core/types';
import { settingText, type SettingsNotice } from '@favilla/core/i18n';
import type { Effort, Info, Message, PreparingView, ProviderView, ReturnedImage, SessionListItem, SessionView, ToolResultPart, TurnChanges } from './types';
import type { ForkPicture } from './resend';
import { refreshUpdate } from './update';
import { preloadSessionStage, warmSessionStage } from './stage-preload';
import { batch, getEvents, setEvents, setState, setStateQuietly, state } from './store/core';
import { statusOf, stored, store } from './store/persist';
import { toast } from './store/ui';
import { applyLive, EMPTY_LIVE, indexResults, liveIn, liveOf, LIVE_EVENTS, preparingOf, withServerLive, jobsShape } from './store/live';
import { mergeServerDraft } from './store/drafts';
import { askWhole, holdWarm, joinView, noteDeltaViews, observeViewEvent, recentViews, rememberView, sameMessage, seedFromRelative, branchSeed, takeWarm, viewPath, viewRequests, warms, type Warm } from './store/views';
import { forkCutEnd, insertBranchRow, placeReplacements, replaceSessionRow, withoutSessionRows } from './store/branches';
import { folderKey, newGroupId, normalizeGroups, saveGroups, stringList, withoutSessions } from './store/groups';
import type { DraftOptions, Live, SessionEvent, SessionObserver, State, StreamPiece, ViewRequest } from './store/types';

/**
 * The window's store: its state (store/core.ts), and the actions and server events that change it. The parts that
 * stand on their own are in store/: the shapes (types.ts), what is kept (persist.ts), the window's own controls
 * (ui.ts), what is under way in a session (live.ts, drafts.ts), its views (views.ts), and the sidebar's rows and
 * groups (branches.ts, groups.ts). Everything the app imports comes from here.
 */
export type { ChangesDoc, DialogState, DraftOptions, Failure, FileDoc, Live, MediaDoc, PanelDoc, SettingsPage, State, Toast, UiState, ViewerImage } from './store/types';
export { flushUiState, saveUi, store, stored } from './store/persist';
export { getState, onState, setState, useStore } from './store/core';
export { confirmDialog, dismissToast, setUi, toast } from './store/ui';
export { jobsShape, preparingOf } from './store/live';
export { RECENT_VIEW_LIMIT, joinView, warmRender, warmSession } from './store/views';
export { folderKey, normalizeGroups } from './store/groups';

/**
 * The model and effort the user last worked with: a new session starts with them (the settings' defaults only
 * until there is a last one). Kept by the server too, as the page's storage can be a new one.
 */
let lastPick: DraftOptions = stored<DraftOptions>('favilla.last', {});

function noteLast(model?: string, effort?: Effort): void {
  const next = { ...lastPick, ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
  if (next.model === lastPick.model && next.effort === lastPick.effort) return;
  lastPick = next;
  store('favilla.last', lastPick);
}

/** What a new session starts with: the last pick, less a model no configured provider has any more. */
function startPick(): DraftOptions {
  const known = state.providers.some((p) => p.configured && p.models.some((m) => m.ref === lastPick.model));
  return { ...(known ? { model: lastPick.model } : {}), ...(lastPick.effort ? { effort: lastPick.effort } : {}) };
}

export function settingSaveError(error: unknown, load: () => void | Promise<void> = () => actions.loadSettings()): void {
  const retry = error instanceof ApiError && error.settingsConflict
    ? () => { void Promise.resolve().then(load).catch((e) => toast((e as Error).message, 'error')); } : undefined;
  toast((error as Error).message, 'error', retry);
}

const shownSettings = new Set<string>();

function showSettings(notices: readonly SettingsNotice[] = []): void {
  const lang = resolveLang(state.info?.config.language);
  for (const note of notices) {
    if (shownSettings.has(note.id)) continue;
    shownSettings.add(note.id);
    toast(settingText(note, (key) => translate(lang, key)), 'error');
  }
}

function updateInfo(info: Info): void {
  if (info.deltaViews) noteDeltaViews();
  setState({ info });
  showSettings(info.settingsNotices);
}

const receivedInputs = new Set<string>();

function returnToComposer(items: NonNullable<SessionView['returned']>, sessionId?: string): Partial<Pick<State, 'returned'>> {
  const ids = items.flatMap((p) => p.id ? [p.id] : []);
  const fresh = items.filter((p) => {
    if (!p.id) return true;
    if (receivedInputs.has(p.id)) return false;
    receivedInputs.add(p.id);
    if (receivedInputs.size > 4096) receivedInputs.delete(receivedInputs.values().next().value!);
    return true;
  });
  // A view and a replay can both carry the input. Acknowledge after putting it back, even if we already saw it.
  if (sessionId && ids.length) queueMicrotask(() => {
    void api(`/sessions/${sessionId}/returned`, { body: { ids } }).catch(() => {});
  });
  return fresh.length ? { returned: { items: [...(state.returned?.items ?? []), ...fresh.map(({ text, images }) => ({ text, images }))], at: Date.now() } } : {};
}

const sessionObservers = new Set<SessionObserver>();

/** An open sheet sees its session's events, including ones relayed through a parent. */
export function observeSession(observer: SessionObserver): () => void {
  sessionObservers.add(observer);
  return () => sessionObservers.delete(observer);
}

/** A session's list of shell jobs that moved only running jobs' latest lines, kept without telling subscribers. */
function quietJobs(id: string, jobs: ShellJobRun[]): void {
  if (id === state.activeId) setStateQuietly({ shellJobs: jobs });
  else {
    const live = state.lives.get(id);
    if (live) setStateQuietly({ lives: new Map(state.lives).set(id, { ...live, shellJobs: jobs }) });
  }
}

/** The sessions' records with the open one's kept in, for a switch away from it. */
function stash(): Map<string, Live> {
  // A session cut back while its branch is made is kept as it was: the cut is only what the branch will hold.
  if (forking && forking.id === state.activeId) rememberView(forking.session, forking.results);
  else if (state.session && state.session.meta.id === state.activeId && !state.session.sessionLoading) rememberView(state.session, state.results);
  const lives = new Map(state.lives);
  if (state.activeId) lives.set(state.activeId, liveOf(state));
  return lives;
}

function selectSession(id: string, replaced?: string) {
  const lives = stash();
  const kept = lives.get(id) ?? EMPTY_LIVE();
  lives.delete(id);
  if (replaced) {
    lives.delete(replaced);
    recentViews.delete(replaced);
  }
  store('favilla.session', id);
  const cached = state.session?.meta.id === id ? { session: state.session, results: state.results } : recentViews.get(id);
  return {
    activeId: id,
    ...(cached ? { session: cached.session, results: cached.results } : {}),
    ...kept,
    lives,
  };
}

/**
 * The tool results of `messages`: those of the first `kept` taken from `held` (the same objects the timeline drew
 * them with), the rest from the messages' own parts.
 */
function resultsOf(messages: readonly Message[], held: Map<string, ToolResultPart>, kept: number): Map<string, ToolResultPart> {
  const results = new Map<string, ToolResultPart>();
  for (let i = 0; i < messages.length; i++) {
    for (const p of messages[i].parts) if (p.type === 'tool_result') results.set(p.callId, (i < kept && held.get(p.callId)) || p);
  }
  return results;
}

/** The open session as it was before it was cut back for a branch on its way (actions.fork), while it is. */
let forking: { id: string; session: SessionView; results: Map<string, ToolResultPart> } | null = null;

const EMPTY_USAGE: SessionView['usage'] = { contextTokens: 0, contextWindow: 0, compactAt: 0, totalInput: 0, totalOutput: 0, cacheRead: 0, cacheWrite: 0, cost: 0, requests: 0 };

/**
 * A session opened before its view is in hand: its row says enough (title, folder, model) to draw it at once, with an
 * empty conversation marked as loading, instead of leaving the last session on screen until the server answers.
 */
function standIn(id: string): Pick<State, 'session' | 'results'> | null {
  const row = state.sessions.find((x) => x.id === id);
  if (!row) return null;
  const { home, live, ...meta } = row;
  const provider = state.providers.find((p) => p.id === meta.provider);
  const model = provider?.models.find((m) => m.id === meta.model) ?? {
    ref: `${meta.provider}/${meta.model}`, provider: meta.provider, id: meta.model, name: meta.model, family: '',
    contextWindow: 0, maxOutput: 0, efforts: [meta.effort], defaultEffort: meta.effort, vision: false,
  };
  const status: SessionView['status'] = live === 'running' || live === 'compacting' || live === 'waiting' ? live : 'idle';
  // The start it shares with a branch held in hand is drawn at once, still marked as loading.
  const seed = branchSeed(id);
  const messages = seed?.messages ?? [];
  return {
    session: {
      meta, messages, activeStart: Math.max(0, messages.findLastIndex((m) => m.origin === 'compaction')), todos: [], usage: EMPTY_USAGE, status, turns: [], model, sessionLoading: true,
      pending: { permissions: [], questions: [], plans: [] },
      ...(home ? { following: { holder: null, home } } : {}),
    },
    results: seed ? resultsOf(messages, seed.results, messages.length) : new Map(),
  };
}

function requestSessionView(id: string, opening = false): Promise<void> {
  const pending = viewRequests.get(id);
  if (pending) {
    pending.opening ||= opening;
    return pending.promise;
  }
  const request: ViewRequest = { promise: Promise.resolve(), opening, again: false, retired: new Set(), committed: new Set(), turnEnded: false, turnChanged: false, backgroundChanged: false, shellJobsChanged: false, tools: new Map() };
  let applied = false;
  request.promise = (takeWarm(id) ?? api<SessionView>(viewPath(id))).then((received) => {
    if (state.activeId !== id) return;
    const joined = joinView(id, received);
    if (joined.short) {
      request.again = applied = true;
      return;
    }
    batch(() => {
      let view = joined.view;
      const snapshot = view.live?.draft;
      if (snapshot !== undefined && gathered.size) flushGathered(id);
      const obsolete = snapshot && (request.retired.has(snapshot.messageId) || (request.turnEnded && snapshot.messageId !== request.latestDraft));
      const draft = snapshot === undefined ? {} : mergeServerDraft(state, obsolete ? null : snapshot, request.latestDraft);
      // A message already received over SSE must not disappear when an older view arrives.
      const missingCommit = [...request.committed].some((id) => !view.messages.some((m) => m.id === id));
      const standing = state.session?.meta.id === id && state.session.sessionLoading ? state.session : undefined;
      // Messages the stream added to a stand-in stay after what the view brings, until the next view has them.
      if (missingCommit && standing) {
        const have = new Set(view.messages.map((m) => m.id));
        view = { ...view, messages: [...view.messages, ...standing.messages.filter((m) => !have.has(m.id))] };
      }
      const keepView = missingCommit && state.session?.meta.id === id && !standing;
      if (!keepView) {
        const results = joined.results && !standing ? new Map(joined.results) : indexResults(view);
        for (const [id, result] of request.tools) if (result && !results.has(id)) results.set(id, result);
        const nextSession = request.status ? { ...view, ...request.status } : view;
        rememberView(nextSession, results);
        setState({ session: nextSession, results, ...withServerLive(view, state, request) });
      }
      const returned = view.returned?.filter((p) => request.opening || p.id);
      setState({ ...draft, ...(returned?.length ? returnToComposer(returned, id) : {}) });
      request.again ||= missingCommit;
      if (snapshot !== undefined) {
        request.again ||= !!obsolete || state.draftTails.size > 0
          || (request.latestDraft !== undefined && request.latestDraft !== snapshot?.messageId);
      }
    });
    applied = true;
  }).finally(() => {
    viewRequests.delete(id);
    if (applied && request.again && state.activeId === id) requestSessionView(id).catch(() => {});
  });
  viewRequests.set(id, request);
  return request.promise;
}

/**
 * A change to a session this window only reads, from its event stream: the messages saved since, appended once
 * each, with its plan, usage and meta. A session the other process let go stays read-only until it is opened here
 * by hand: a headless run that resumes it next would find it held by this window and stop.
 */
export function applyFollow(id: string, c: import('./types').FollowChange): void {
  const view = state.session;
  if (!view || view.meta.id !== id || !view.following) return;
  if (c.reset) {
    requestSessionView(id).catch(() => {});
    return;
  }
  const have = new Set(view.messages.map((m) => m.id));
  const added = c.added.filter((m) => !have.has(m.id));
  let results = state.results;
  if (added.length) {
    results = new Map(results);
    for (const m of added) for (const p of m.parts) if (p.type === 'tool_result') results.set(p.callId, p);
  }
  const live = c.following.holder !== null ? 'running' : null;
  setState((st) => ({
    session: { ...view, meta: c.meta, messages: added.length ? [...view.messages, ...added] : view.messages, activeStart: c.activeStart, todos: c.todos, usage: c.usage, following: c.following },
    results,
    sessions: st.sessions.map((x) => (x.id === id ? { ...x, title: c.meta.title, updated: c.meta.updated, live } : x)),
  }));
}

function requestHeldDraft(): void {
  const id = state.activeId;
  if (id && state.draftTails.size && !viewRequests.has(id)) requestSessionView(id).catch(() => {});
}

async function followReplacement(id: string, replacement: Pick<SessionMeta, 'id'> & Partial<SessionMeta>): Promise<void> {
  batch(() => {
    replaceSessionRow(id, replacement);
    moveComposerDraft(id, replacement.id);
    if (state.activeId === id) {
      // Leave the conversation mounted while the new view arrives: it holds the user's composer.
      setState({ ...selectSession(replacement.id, id), ui: { ...state.ui, editing: null } });
    }
  });
  if (state.activeId !== replacement.id) return;
  if (state.session?.meta.id !== replacement.id) await requestSessionView(replacement.id, true);
  const view = state.session;
  if (view?.meta.id === replacement.id && state.sessions.some((row) => row.id === replacement.id)) {
    setState({ sessions: state.sessions.map((row) => row.id === replacement.id ? { ...row, ...view.meta, updated: row.updated } : row) });
  }
}

/** How many sessions the sidebar lists, newest first, across every folder. */
const SESSION_LIMIT = 800;

/**
 * The folders listed in the sidebar, in the order they were first opened, newest first. A folder already there keeps
 * its place: moving it to the top each time a session in it was opened made the list jump about under the pointer.
 */
function remember(folder: string): string[] {
  if (state.recent.some((f) => folderKey(f) === folderKey(folder))) return state.recent;
  const recent = [folder, ...state.recent].slice(0, 16);
  store('favilla.recent', recent);
  return recent;
}

// ── actions ────────────────────────────────────────────────────────────────

/** The next look at the providers while a model list is being fetched. */
let listsDue: ReturnType<typeof setTimeout> | undefined;

/** A new session's view taken in: its row first in the list at once, the list itself asked for again after. */
function adoptCreated(view: SessionView): void {
  batch(() => {
    moveComposerDraft(null, view.meta.id);
    const row: SessionListItem = { ...view.meta, live: view.status === 'idle' ? null : view.status };
    setState({
      activeId: view.meta.id, session: view, results: indexResults(view), ...EMPTY_LIVE(), lives: stash(), draft: {},
      sessions: [row, ...state.sessions.filter((s) => s.id !== view.meta.id)],
    });
    store('favilla.session', view.meta.id);
  });
  void actions.loadSessions().catch(() => {});
}

/** The message as the conversation shows it while the turn gets it ready, its pictures from their own bytes. */
function shownPreparing(text: string, pictures: { mediaType: string; name?: string; data: string }[]): PreparingView {
  return {
    text, images: pictures.length, local: true,
    ...(pictures.length ? { attachments: pictures.map((p, i) => ({ id: `local-${i}`, mediaType: p.mediaType, blob: '', name: p.name, preview: `data:${p.mediaType};base64,${p.data}` })) } : {}),
  };
}

/**
 * The open session shows the message sent and itself at work at once, when it was idle: a busy one queues the message,
 * and the queue says so. Returns what puts it back as it was, for a send that failed, unless the server has moved on.
 */
function showSending(id: string, shown: PreparingView): () => void {
  const view = state.session;
  if (!view || view.meta.id !== id || view.status !== 'idle' || view.sessionLoading || view.following || preparingOf(view)) return () => {};
  const before = state.turnStarted;
  const started = before ?? Date.now();
  const row = state.sessions.find((x) => x.id === id);
  setState((s) => ({
    session: { ...view, status: 'running', preparing: shown },
    turnStarted: started,
    sessions: row ? s.sessions.map((x) => (x.id === id ? { ...x, live: 'running' } : x)) : s.sessions,
  }));
  return () => {
    const now = state.session;
    // An event since has said what the session does; it stands.
    if (now?.meta.id !== id || now.preparing !== shown) return;
    setState((s) => ({
      session: { ...now, status: view.status, preparing: view.preparing },
      ...(s.turnStarted === started && s.activeId === id ? { turnStarted: before } : {}),
      sessions: row ? s.sessions.map((x) => (x.id === id && x.live === 'running' ? { ...x, live: row.live } : x)) : s.sessions,
    }));
  };
}

/** What the user just worked with is what the next new session starts with. */
function noteSent(id: string): void {
  const meta = state.session?.meta.id === id ? state.session.meta : null;
  if (meta) noteLast(`${meta.provider}/${meta.model}`, meta.effort);
}

/** The sessions events came for while a session made with its first message was on its way, its id not yet known. */
let creating: Set<string> | null = null;

/**
 * The first message of a new session, from the start page. The conversation stands at once with the message in it,
 * before the session exists: a view of its own, with no id, so nothing asks the server about it (every request
 * waits for an id), while one request makes the session and sends the message. A server that predates sending with
 * the creation answers with the session alone, and the message goes after it as before (`sent` false). On a failure
 * the start page comes back and the error is thrown.
 */
async function createAndSend(body: { text: string; images: { mediaType: string; name?: string; data: string }[]; interrupt?: boolean }, shown: PreparingView): Promise<{ id: string; sent: boolean }> {
  warmSessionStage();
  const standing = newSessionStandIn(shown);
  const started = Date.now();
  setState({ session: standing, results: new Map(), turnStarted: started });
  const heard = (creating = new Set());
  let view: SessionView & { sent?: boolean };
  try {
    view = await api<SessionView & { sent?: boolean }>('/sessions', { body: { cwd: state.folder, ...state.draft, send: body } });
  } catch (e) {
    if (state.session === standing) setState({ session: null, turnStarted: null });
    throw e;
  } finally {
    if (creating === heard) creating = null;
  }
  // The user went elsewhere meanwhile (another session, a new one): the session is made, and the list shows it.
  if (state.session !== standing) {
    void actions.loadSessions().catch(() => {});
    return { id: view.meta.id, sent: true };
  }
  if (!view.sent) {
    setState({ turnStarted: null });
    adoptCreated(view);
    return { id: view.meta.id, sent: false };
  }
  const id = view.meta.id;
  batch(() => {
    moveComposerDraft(null, id);
    const known = state.lives.has(id);
    const selected = selectSession(id);
    const snapshot = view.live?.draft;
    const draft = snapshot && (!known || selected.drafts.has(snapshot.messageId) || selected.draftTails.has(snapshot.messageId)) ? mergeServerDraft(selected, snapshot) : {};
    const live = !known ? withServerLive(view, selected) : {};
    const turnStarted = live.turnStarted ?? selected.turnStarted ?? (view.status === 'idle' ? null : started);
    // Until the conversation has the message, or the server says it gets it ready, the one drawn stays.
    const { sent: _sent, ...rest } = view;
    const keep = !preparingOf(view) && !view.messages.some((m) => m.origin === 'user') && view.status !== 'idle';
    const session: SessionView = keep ? { ...rest, preparing: shown } : rest;
    const row: SessionListItem = { ...view.meta, live: view.status === 'idle' ? null : view.status };
    setState({
      ...selected, ...live, ...draft, turnStarted, session, results: indexResults(view), draft: {},
      sessions: [row, ...state.sessions.filter((s) => s.id !== id)],
    });
    if (snapshot && !state.drafts.has(snapshot.messageId)) requestSessionView(id).catch(() => {});
  });
  // Events of the new session that came before the window knew its id may be newer than the view: it is asked again.
  if (heard.has(id)) requestSessionView(id).catch(() => {});
  void actions.loadSessions().catch(() => {});
  return { id, sent: true };
}

/** The conversation of a session about to be made: the start page's folder, model and choices, no messages yet. */
function newSessionStandIn(shown: PreparingView): SessionView {
  const ref = state.draft.model ?? state.info?.config.model ?? '';
  const known = state.providers.flatMap((p) => p.models).find((m) => m.ref === ref);
  const cut = ref.indexOf('/');
  const provider = known?.provider ?? (cut > 0 ? ref.slice(0, cut) : '');
  const id = known?.id ?? (cut > 0 ? ref.slice(cut + 1) : ref);
  const effort: Effort = state.draft.effort ?? state.info?.config.effort ?? known?.defaultEffort ?? 'medium';
  const model = known ?? { ref, provider, id, name: id, family: '', contextWindow: 0, maxOutput: 0, efforts: [effort], defaultEffort: effort, vision: false };
  const now = Date.now();
  const meta = { id: '', title: '', cwd: state.folder, created: now, updated: now, provider, model: id, effort, mode: state.draft.mode ?? 'build', profile: '' } as SessionMeta;
  return {
    meta, messages: [], activeStart: 0, todos: [], usage: EMPTY_USAGE, status: 'running', turns: [], model, preparing: shown,
    pending: { permissions: [], questions: [], plans: [] },
  };
}

/** The server's state, list and the session the window had open, in one answer (GET /api/bootstrap). */
interface Bootstrap {
  info: Info;
  providers: ProviderView[];
  sessions: SessionListItem[];
  session: SessionView | null;
}

const isBootstrap = (b: Partial<Bootstrap> | null | undefined): b is Bootstrap =>
  !!b && !!b.info && typeof b.info === 'object' && 'config' in b.info && Array.isArray(b.providers) && Array.isArray(b.sessions);

/**
 * The start in one request: the settings, the providers, the sessions and the view of `want`, the session this window
 * had open. That view waits as a warm one for the open to take, so an event for the session on the way makes the open
 * ask again (applyEvent marks it stale). Null from a server that predates the request, which answers 404 or, in
 * tests, anything else. `events`: an event came meanwhile, so the list may be behind it.
 */
async function bootstrap(want: string | null): Promise<(Bootstrap & { events: boolean }) | null> {
  const asked = api<Partial<Bootstrap>>(`/bootstrap?limit=${SESSION_LIMIT}${want ? `&session=${encodeURIComponent(want)}` : ''}`).catch(() => null);
  let warm: Warm | undefined;
  if (want) {
    warm = holdWarm(want, asked.then((b) => {
      if (isBootstrap(b) && b.session?.meta?.id === want) return b.session;
      throw new Error('no view');
    }));
  }
  const heard = eventsHeard;
  const boot = await asked;
  if (!isBootstrap(boot)) {
    if (want && warms.get(want) === warm) warms.delete(want);
    return null;
  }
  if (want && boot.session?.meta?.id !== want && warms.get(want) === warm) warms.delete(want);
  return { ...boot, events: eventsHeard !== heard };
}

/** Events received, counted: a list asked for meanwhile can be behind them. */
let eventsHeard = 0;

export const actions = {
  async boot(): Promise<void> {
    getEvents()?.();
    const incompleteViews = new Set<string>();
    setEvents(connectEvents(onEvent, (connection, resumed) => {
      setState({ connection });
      if (connection !== 'open') return;
      for (const observer of sessionObservers) observer.reconnect();
      if (!state.loading) actions.loadSessions().catch(() => {});
      const needsView = !!state.activeId && incompleteViews.has(state.activeId);
      incompleteViews.clear();
      if (resumed && !needsView) {
        if (gathered.size) flushGathered();
        requestHeldDraft();
        return;
      }
      const id = state.activeId;
      if (id) {
        const pending = viewRequests.get(id);
        // A view taken before the connection joined can miss pieces even when no later delta exposes the gap.
        if (pending) pending.again = true;
        const ready = pending ? pending.promise.then(() => viewRequests.get(id)?.promise) : actions.refreshSession();
        return ready.then(() => true, () => false);
      }
    }, {
      session: state.activeId,
      replay(events) {
        batch(() => {
          for (const e of events) {
            // These events announce a history change but do not carry the rewritten parts of the view.
            if (e.type === 'message.updated' || (e.type === 'compaction' && (e.phase === 'end' || e.phase === 'pruned'))) incompleteViews.add(e.sessionId);
            onEvent(e, true);
          }
          if (gathered.size) flushGathered();
        });
      },
      draft(id, draft) {
        if (id !== state.activeId) return;
        batch(() => {
          if (gathered.size) flushGathered(id);
          const request = viewRequests.get(id);
          if (request?.retired.has(draft.messageId)) return;
          if (request) request.latestDraft = draft.messageId;
          setState(mergeServerDraft(state, draft));
        });
        requestHeldDraft();
      },
    }, onEvents));
    // The session this window had open, known before any answer: its code starts loading with the request.
    const localSession = stored<string | null>('favilla.session', null);
    if (localSession) warmSessionStage();
    // A phone takes the settings, providers and list in the same one answer, without the session's view in it: over
    // the sealed channel that view can be megabytes, and the page would wait for it. The view is asked for beside it.
    const booting = bootstrap(remoteMode ? null : localSession || null);
    if (remoteMode && localSession) holdWarm(localSession, api<SessionView>(viewPath(localSession)));
    // On the desktop the window reopens straight into that session: its code is waited for beside the answer, so the
    // conversation draws in the same turn as the list. A phone never waits for it.
    const boot = !remoteMode && localSession && typeof document !== 'undefined'
      ? (await Promise.all([booting, preloadSessionStage().catch(() => null)]))[0]
      : await booting;
    let sessionsReady: Promise<void>;
    let info: Info;
    let providers: ProviderView[];
    if (boot) {
      ({ info, providers } = boot);
      setState({ sessions: placeReplacements(boot.sessions, state.sessions) });
      sessionsReady = Promise.resolve();
      // An event that came while the answer was on its way can be newer than its list: the list is asked for again.
      if (boot.events) void actions.loadSessions().catch(() => {});
    } else {
      // A server from before /bootstrap: the three requests side by side, as before.
      sessionsReady = actions.loadSessions();
      [info, providers] = await Promise.all([api<Info>('/info'), api<ProviderView[]>('/providers')]);
    }
    if (info.deltaViews) noteDeltaViews();
    // The server's state also reaches another window. Use it for keys this window has never saved.
    const ui = info.ui ?? {};
    const folder = stored('favilla.folder', ui.folder ?? '') || info.cwd;
    setState({ recent: stored('favilla.recent', ui.recent ?? []), pinned: stored('favilla.pinned', ui.pinned ?? []), collapsed: stored('favilla.collapsed', ui.collapsed ?? []), sessionGroups: normalizeGroups(stored('favilla.sessionGroups', ui.sessionGroups ?? [])), favoriteModels: stringList(stored('favilla.favoriteModels', ui.favoriteModels ?? [])) });
    const layout = stored('favilla.layout', ui.layout);
    if (layout && window.matchMedia('(min-width: 1180px)').matches) setState((s) => ({ ui: { ...s.ui, ...layout } }));
    lastPick = stored<DraftOptions>('favilla.last', ui.last ?? {});
    const last = stored('favilla.session', ui.session ?? '');
    setState({ info, providers, folder, recent: remember(folder), loading: false, reopening: !!last });
    // Not waited for: a server from before the update check answers 404, and the page works the same without it.
    void refreshUpdate();
    showSettings(info.settingsNotices);
    setState({ draft: startPick() });
    store('favilla.folder', folder);
    try {
      await sessionsReady;
      if (last && state.sessions.some((s) => s.id === last)) {
        warmSessionStage();
        // The session's view came with the answer when the window knew it: the open takes it instead of asking.
        await actions.open(last);
      }
    } finally {
      if (state.reopening) setState({ reopening: false });
    }
  },

  async loadSessions(): Promise<void> {
    const positions = state.sessions;
    for (;;) {
      const before = state.sessions;
      // Every folder's: the sidebar lists them by folder, and a session at work anywhere shows there.
      const sessions = await api<SessionListItem[]>(`/sessions?limit=${SESSION_LIMIT}`);
      // An event may have changed the list after the server made its snapshot.
      if (state.sessions !== before) continue;
      setState({ sessions: placeReplacements(sessions, positions) });
      return;
    }
  },

  async loadProviders(): Promise<void> {
    const providers = await api<ProviderView[]>('/providers');
    setState({ providers });
    // A model list on its way is asked after until it comes, so its models and its state show without a reload.
    clearTimeout(listsDue);
    if (providers.some((p) => p.fetching)) listsDue = setTimeout(() => void actions.loadProviders().catch(() => {}), 1500);
  },

  async loadSettings(): Promise<void> {
    await Promise.all([api<Info>('/info').then(updateInfo), actions.loadProviders()]);
  },

  async setConfig(patch: Record<string, unknown>, basis: SettingBasis | undefined = state.info?.basis): Promise<void> {
    await api('/config', { method: 'PUT', body: { ...patch, basis } });
    updateInfo(await api<Info>('/info'));
  },

  async setFolder(folder: string): Promise<void> {
    store('favilla.folder', folder);
    store('favilla.session', '');
    setState({ folder, recent: remember(folder), activeId: null, session: null, ...EMPTY_LIVE(), lives: stash(), draft: startPick() });
    await actions.loadSessions();
  },

  forgetFolder(folder: string): void {
    actions.forgetFolders([folder]);
  },

  /** Take several folders off the sidebar at once; their sessions are kept. */
  forgetFolders(folders: string[]): void {
    const gone = new Set(folders.map(folderKey));
    const recent = state.recent.filter((f) => !gone.has(folderKey(f)));
    if (recent.length === state.recent.length) return;
    store('favilla.recent', recent);
    setState({ recent });
  },

  /** Fold or unfold a folder in the sidebar. */
  fold(folder: string, folded: boolean): void {
    const key = folderKey(folder);
    const collapsed = folded ? [...new Set([...state.collapsed, key])] : state.collapsed.filter((k) => k !== key);
    store('favilla.collapsed', collapsed);
    setState({ collapsed });
  },

  /**
   * Fold sessions into a new group of their folder, or into the group `opts.groupId` (only those of its folder go in).
   * Sessions from several folders make a group in each folder holding two or more of them, or one of a single session
   * when the group is named. A session leaves any group it was in. Returns the group made or added to, or null.
   */
  groupSessions(ids: string[], opts: { title?: string; groupId?: string } = {}): string | null {
    const order = new Map(state.sessions.map((s, i) => [s.id, i]));
    const byId = new Map(state.sessions.map((s) => [s.id, s]));
    const place = (id: string) => order.get(id) ?? Number.MAX_SAFE_INTEGER;
    const wanted = [...new Set(ids)].filter((id) => byId.has(id)).sort((a, b) => place(a) - place(b));
    if (!wanted.length) return null;
    const title = opts.title?.trim() ?? '';
    if (opts.groupId) {
      const target = state.sessionGroups.find((g) => g.id === opts.groupId);
      if (!target) return null;
      const moving = wanted.filter((id) => folderKey(byId.get(id)!.cwd) === target.folder);
      if (!moving.length) return null;
      const next = withoutSessions(state.sessionGroups, new Set(moving), target.id).map((g) =>
        g.id === target.id ? { ...g, ...(title ? { title } : {}), sessionIds: [...new Set([...g.sessionIds, ...moving])].sort((a, b) => place(a) - place(b)) } : g,
      );
      saveGroups(next);
      return target.id;
    }
    const byFolder = new Map<string, string[]>();
    for (const id of wanted) {
      const fk = folderKey(byId.get(id)!.cwd);
      let list = byFolder.get(fk);
      if (!list) byFolder.set(fk, (list = []));
      list.push(id);
    }
    let next = state.sessionGroups;
    let made: string | null = null;
    for (const [folder, sessionIds] of byFolder) {
      if (sessionIds.length < (title ? 1 : 2)) continue;
      const id = newGroupId();
      next = [...withoutSessions(next, new Set(sessionIds)), { id, folder, ...(title ? { title } : {}), sessionIds, folded: true, created: Date.now() }];
      made ??= id;
    }
    if (made) saveGroups(next);
    return made;
  },

  /** Fold or open a group of sessions in the sidebar. */
  foldSessionGroup(groupId: string, folded: boolean): void {
    if (!state.sessionGroups.some((g) => g.id === groupId && g.folded !== folded)) return;
    saveGroups(state.sessionGroups.map((g) => (g.id === groupId ? { ...g, folded } : g)));
  },

  /** Name a group; an empty name takes the name off, and the group goes by its newest session's title again. */
  renameSessionGroup(groupId: string, title: string): void {
    const name = title.trim();
    const group = state.sessionGroups.find((g) => g.id === groupId);
    if (!group || (group.title ?? '') === name) return;
    saveGroups(
      state.sessionGroups.map((g) => {
        if (g.id !== groupId) return g;
        const { title: _old, ...rest } = g;
        return name ? { ...rest, title: name } : rest;
      }),
    );
  },

  /** Take a group apart: its sessions stay where they are in their folder. */
  ungroupSessions(groupId: string): void {
    if (state.sessionGroups.some((g) => g.id === groupId)) saveGroups(state.sessionGroups.filter((g) => g.id !== groupId));
  },

  /** Take one session out of its group, back among its folder's other sessions. */
  removeFromSessionGroup(sessionId: string): void {
    const next = withoutSessions(state.sessionGroups, new Set([sessionId]));
    if (next !== state.sessionGroups) saveGroups(next);
  },

  pin(id: string, pinned: boolean): void {
    const list = pinned ? [id, ...state.pinned.filter((p) => p !== id)] : state.pinned.filter((p) => p !== id);
    store('favilla.pinned', list);
    setState({ pinned: list });
  },

  /** Take several sessions off the top of the sidebar at once. */
  unpinSessions(ids: Iterable<string>): void {
    const gone = new Set(ids);
    const list = state.pinned.filter((p) => !gone.has(p));
    if (list.length === state.pinned.length) return;
    store('favilla.pinned', list);
    setState({ pinned: list });
  },

  /** Star a model, or take its star off: starred models stand first in the model picker. */
  toggleFavoriteModel(ref: string): void {
    if (!ref) return;
    const list = state.favoriteModels.includes(ref) ? state.favoriteModels.filter((r) => r !== ref) : [...state.favoriteModels, ref];
    store('favilla.favoriteModels', list);
    setState({ favoriteModels: list });
  },

  async open(id: string): Promise<void> {
    // A session in another folder makes that folder the current one: a new session, the files and the rules follow it.
    const cwd = state.sessions.find((s) => s.id === id)?.cwd;
    if (cwd && folderKey(cwd) !== folderKey(state.folder)) {
      store('favilla.folder', cwd);
      setState({ folder: cwd, recent: remember(cwd) });
    }
    const selected = selectSession(id);
    const unheld = selected.session === undefined && state.session?.meta.id !== id;
    // A branch of a session held in hand, or the session a held branch came from: their shared start is drawn at once
    // and only what follows it is asked for.
    if (unheld) seedFromRelative(id, state.sessions);
    const cold = unheld ? standIn(id) : null;
    setState(cold ? { ...selected, ...cold } : selected);
    try {
      await requestSessionView(id, true);
    } catch (e) {
      // The stand-in stops saying it loads: the row is all there is to show.
      const s = state.session;
      if (s?.meta.id === id && s.sessionLoading) setState({ session: { ...s, sessionLoading: false } });
      throw e;
    }
  },

  /** Leave the open session; the next message starts a new one in the current folder. */
  newSession(): void {
    warmSessionStage();
    store('favilla.session', '');
    setState({ activeId: null, session: null, ...EMPTY_LIVE(), lives: stash(), draft: startPick() });
  },

  async refreshSession(): Promise<void> {
    const id = state.activeId;
    if (!id) return;
    await requestSessionView(id);
  },

  /**
   * Branch the open session at a message and switch to the branch. With `text`, the message is sent again,
   * changed, in the branch; `undo` first puts back the files the session changed from that point on; `replace`
   * drops the conversation after that point, the branch taking the session's place. With `images`, `text` is the
   * whole message, what it carries after the words included, and it goes with these pictures, each kept from the
   * message by its place among its pictures or new with its data; without, the server adds what the message carried.
   */
  async fork(message: string, where: 'before' | 'after', opts: { undo?: boolean; text?: string; replace?: boolean; images?: ForkPicture[] } = {}): Promise<string[]> {
    const id = state.activeId;
    if (!id) return [];
    // A second branch while one is on its way cuts the session as it was, not the cut already drawn.
    const earlier = forking?.id === id ? forking : null;
    const before = earlier?.session ?? (state.session?.meta.id === id && !state.session.sessionLoading ? state.session : null);
    const prevResults = earlier?.results ?? state.results;
    const prevEditing = state.ui.editing;
    // Where the branch ends: before the message, or after the turn it answers, short of any wake that came after it.
    const at = before ? before.messages.findIndex((m) => m.id === message) : -1;
    const cutEnd = before ? forkCutEnd(before.messages, at, where) : at;
    const sending = Boolean(opts.text?.trim() || opts.images?.length);
    // The conversation shows the branch at once: the history up to the cut, the same message objects, and the message
    // sent again as the one being got ready. The server's view takes over when it comes.
    let shown: SessionView | null = null;
    if (before && at >= 0) {
      shown = {
        ...before, messages: before.messages.slice(0, cutEnd), status: sending ? 'running' : 'idle',
        preparing: sending ? { ...shownPreparing(opts.text ?? '', (opts.images ?? []).filter((p): p is Exclude<ForkPicture, { keep: number }> => 'data' in p)), images: opts.images?.length ?? 0 } : null,
        pending: { permissions: [], questions: [], plans: [] },
      };
      const optimistic = shown;
      forking = { id, session: before, results: prevResults };
      batch(() => setState({
        session: optimistic, results: resultsOf(optimistic.messages, prevResults, cutEnd),
        ...(sending || opts.replace ? { ui: { ...state.ui, editing: null } } : {}),
      }));
    }
    // A server that answers views with only what is new is asked for the branch's after the start it shares.
    const cursor = before && at >= 0 && cutEnd > 0 && state.info?.deltaViews ? { after: before.messages[cutEnd - 1].id, count: cutEnd } : {};
    let view: SessionView & { restored?: string[] };
    try {
      view = await api<SessionView & { restored?: string[] }>(`/sessions/${id}/fork`, {
        body: { message, where, undo: !!opts.undo, text: opts.text, replace: !!opts.replace, ...(opts.images && { images: opts.images }), ...cursor },
      });
    } catch (e) {
      if (forking?.id === id) forking = null;
      // Put back as it was, the editor and what the user wrote in it too, for the caller to say what went wrong.
      if (shown && before && state.activeId === id && state.session?.meta.id === id) {
        const moved = state.session !== shown;
        setState({ session: before, results: prevResults, ui: { ...state.ui, editing: prevEditing } });
        // Something came for the session meanwhile: its view is asked for again.
        if (moved) requestSessionView(id).catch(() => {});
      }
      throw e;
    }
    // The history the branch shares with the session is kept as the very objects the timeline drew.
    const held = before?.messages ?? [];
    const shared = at >= 0 ? cutEnd : 0;
    let messages: Message[];
    let kept = 0;
    if (typeof view.deltaFrom === 'number' && view.deltaFrom <= shared) {
      kept = view.deltaFrom;
      messages = held.slice(0, kept).concat(view.messages);
    } else {
      if (typeof view.deltaFrom === 'number' && view.deltaFrom > 0) askWhole(view.meta.id);
      messages = view.messages.map((m, i) => {
        const old = i < shared ? held[i] : undefined;
        if (old && old.id === m.id && sameMessage(old, m)) {
          if (kept === i) kept++;
          return old;
        }
        return m;
      });
    }
    const { deltaFrom, restored, ...rest } = view;
    const partial = typeof deltaFrom === 'number' && deltaFrom > shared;
    // A delta past the start held cannot be joined: drawn as loading until the whole view, asked for below, comes.
    const joined: SessionView = partial ? { ...rest, messages, sessionLoading: true } : { ...rest, messages, ...(kept > 0 ? { carried: id } : {}) };
    const results = resultsOf(messages, prevResults, kept);
    if (!partial) rememberView(joined, results);
    let placed = false;
    batch(() => {
      // Switching away from the cut session keeps it as it was (stash), so `forking` stands until the switch is made.
      try {
        if (opts.replace) {
          placed = replaceSessionRow(id, view.meta);
          moveComposerDraft(id, view.meta.id);
        } else {
          insertBranchRow(view.meta, view.status);
        }
        if (state.activeId !== id) return;
        const known = state.lives.has(view.meta.id);
        const selected = selectSession(view.meta.id, opts.replace ? id : undefined);
        const snapshot = view.live?.draft;
        const draft = snapshot && (!known || selected.drafts.has(snapshot.messageId) || selected.draftTails.has(snapshot.messageId))
          ? mergeServerDraft(selected, snapshot)
          : {};
        setState({
          ...selected, ...(!known ? withServerLive(view, selected) : {}), ...draft,
          session: joined, results, ui: { ...state.ui, editing: null },
        });
        // With events already received, a different draft in the fork view can be older than them; a delta that does
        // not fit what was held is asked for whole.
        if (partial || (snapshot && !state.drafts.has(snapshot.messageId))) requestSessionView(view.meta.id).catch(() => {});
      } finally {
        if (forking?.id === id) forking = null;
      }
    });
    requestHeldDraft();
    if (!placed) void actions.loadSessions().catch(() => {});
    return restored ?? [];
  },

  /**
   * `interrupt`: while the agent works, stop the step under way (a slow stream, a long read) so it reads this message
   * now, instead of after that step. Background shell jobs keep running.
   *
   * The message stands in the conversation the moment it is sent, as the turn's message being got ready, and the
   * session shows it working; the server's own events take over from there. A message that does not go comes back to
   * the composer: through `restore` (the composer's own draft) when given, which the caller also does on a throw, or
   * as a returned message otherwise.
   */
  async send(text: string, images: ReturnedImage[] = [], restore?: () => void, opts?: { interrupt?: boolean }): Promise<void> {
    // A picture handed back after a stop comes as the address of the bytes the server keeps: they go out whole again,
    // before anything is shown or sent. Without one, the message shows in the same frame as the call.
    const kept = images.filter((img) => img.data || img.url);
    const pictures = kept.some((img) => !img.data)
      ? await Promise.all(kept.map(async ({ mediaType, data, name, url }) => ({ mediaType, name, data: data || (await pictureData(url!)) }))).catch(() => {
        throw new Error(translate(resolveLang(state.info?.config.language), 'Could not load an attached image. Attach it again.'));
      })
      : kept.map(({ mediaType, data, name }) => ({ mediaType, name, data }));
    const body = opts?.interrupt ? { text, images: pictures, interrupt: true } : { text, images: pictures };
    const shown = shownPreparing(text, pictures);
    const giveBack = () => {
      if (!restore) setState(returnToComposer([{ text, images: pictures }]));
    };
    let id = state.activeId;
    if (!id) {
      const created = await createAndSend(body, shown).catch((e: unknown) => {
        giveBack();
        throw e;
      });
      if (created.sent) {
        noteSent(created.id);
        return;
      }
      id = created.id;
    }
    const undo = showSending(id, shown);
    try {
      await api(`/sessions/${id}/send`, { body });
    } catch (e) {
      undo();
      if (!(e instanceof ApiError) || e.status !== 410 || !e.replacementId) {
        giveBack();
        throw e;
      }
      // The composer can restore its original chips, without taking apart the text sent over the wire.
      const moved = followReplacement(id, { id: e.replacementId }).catch(() => {});
      if (restore) restore();
      else giveBack();
      await moved;
      return;
    }
    noteSent(id);
  },

  /** Go on after a failed turn, from where it stopped: the message is in the history already. */
  async retry(): Promise<void> {
    if (!state.activeId) return;
    await api(`/sessions/${state.activeId}/retry`, { body: {} });
  },

  /** Take back a message sent while the agent works; null once the agent has read it. */
  async unqueue(qid: string): Promise<{ text: string; images: { mediaType: string; data: string; name?: string }[] } | null> {
    if (!state.activeId) return null;
    const r = await api<{ ok: boolean; text?: string; images?: { mediaType: string; data: string; name?: string }[] }>(`/sessions/${state.activeId}/unqueue`, { body: { id: qid } });
    return r.ok ? { text: r.text ?? '', images: r.images ?? [] } : null;
  },

  /**
   * Take back every waiting message, the last first, and put them in the session's draft so no word is lost: their
   * words become the draft when it is empty, and stand before what is being written otherwise, as Take back puts one;
   * their pastes and pictures come too. One the agent read meanwhile stays read. Says how many came back.
   */
  async clearAllQueued(sessionId?: string | null): Promise<number> {
    const id = sessionId ?? state.activeId;
    if (!id) return 0;
    const list = state.session?.meta.id === id ? (state.session.queued ?? []) : [];
    const back: { text: string; images: ReturnedImage[] }[] = [];
    try {
      for (const q of [...list].reverse()) {
        const r = await api<{ ok: boolean; text?: string; images?: ReturnedImage[] }>(`/sessions/${id}/unqueue`, { body: { id: q.id } });
        if (!r.ok) continue;
        back.unshift({ text: r.text ?? '', images: r.images ?? [] });
        // The row goes at once; the server's next queue event says the same.
        setState((s) => (s.session?.meta.id === id && s.session.queued ? { session: { ...s.session, queued: s.session.queued.filter((x) => x.id !== q.id) } } : {}));
      }
    } finally {
      // What came back before a failure is in the draft all the same.
      if (back.length) intoDraft(id, back);
    }
    return back.length;
  },

  /**
   * Have the agent read a waiting message now: the server moves it to the front and stops the step under way. With no
   * id, whatever waits. False once the agent has read it.
   */
  async steer(qid?: string): Promise<boolean> {
    if (!state.activeId) return false;
    const r = await api<{ ok: boolean }>(`/sessions/${state.activeId}/steer`, { body: qid ? { id: qid } : {} });
    return !!r.ok;
  },

  /** New words for a waiting message, in its place in the queue and with its pictures. False once the agent has read it. */
  async editQueued(qid: string, text: string): Promise<boolean> {
    const id = state.activeId;
    if (!id) return false;
    const r = await api<{ ok: boolean }>(`/sessions/${id}/edit-queued`, { body: { id: qid, text } });
    if (!r.ok) return false;
    // The row shows the new words at once; the server's next queue event says the same.
    setState((s) => (s.session?.meta.id === id && s.session.queued ? { session: { ...s.session, queued: s.session.queued.map((q) => (q.id === qid ? { ...q, text } : q)) } } : {}));
    return true;
  },

  /** Change the open session's model, effort, mode or title; before a session exists, remember the choice. */
  async settings(patch: Record<string, unknown>): Promise<void> {
    if (typeof patch.model === 'string' || typeof patch.effort === 'string') noteLast(patch.model as string | undefined, patch.effort as Effort | undefined);
    if (!state.activeId) {
      setState((s) => ({ draft: { ...s.draft, ...(patch as DraftOptions) } }));
      return;
    }
    const id = state.activeId;
    const view = await api<SessionView>(`/sessions/${id}/settings`, { body: patch });
    if (state.activeId === id) setState({ session: view });
  },

  async rename(id: string, title: string): Promise<void> {
    const view = await api<SessionView>(`/sessions/${id}/settings`, { body: { title } });
    setState((s) => ({
      sessions: s.sessions.map((x) => (x.id === id ? { ...x, title: view.meta.title } : x)),
      session: s.session?.meta.id === id ? { ...s.session, meta: view.meta } : s.session,
    }));
  },

  async compact(): Promise<void> {
    if (state.activeId) await api(`/sessions/${state.activeId}/compact`, { body: {} });
  },

  /** Restore the files the last turn with changes touched. Resolves to the number of files restored. */
  async undoLast(): Promise<number> {
    if (!state.activeId) return 0;
    const changes = await api<TurnChanges[]>(`/sessions/${state.activeId}/changes`);
    const last = [...changes].reverse().find((c) => c.files.length);
    if (!last) return 0;
    await api(`/sessions/${state.activeId}/undo`, { body: { turn: last.turn } });
    await actions.refreshSession();
    return last.files.length;
  },

  /** Stop everything the open session runs: its turn and every sub-agent, the background ones too. */
  abort: () => state.activeId && api(`/sessions/${state.activeId}/abort`, { body: {} }),
  /** Stop one sub-agent of the open session; the agent that started it goes on. */
  stopChild: (child: string) => state.activeId && api(`/sessions/${state.activeId}/stop-child`, { body: { child } }),
  permission: (id: string, decision: string) => state.activeId && api(`/sessions/${state.activeId}/permission`, { body: { id, decision } }),
  answer: (id: string, answers: Record<string, string> | null) => state.activeId && api(`/sessions/${state.activeId}/answer`, { body: { id, answers } }),
  plan: (id: string, approved: boolean, feedback?: string) => state.activeId && api(`/sessions/${state.activeId}/plan`, { body: { id, approved, feedback } }),

  /**
   * Delete several sessions in one request. They leave the sidebar at once: their pins go, a group of them left with
   * fewer than two sessions comes apart, and the open one among them gives way to a new session. A server from before
   * the batch request (404) deletes them one by one. The list is read again after, and a refusal is thrown for the
   * caller to say.
   */
  async deleteSessions(ids: string[]): Promise<void> {
    const gone = new Set(ids.filter(Boolean));
    if (!gone.size) return;
    const pinned = state.pinned.filter((p) => !gone.has(p));
    let groupsChanged = false;
    const sessionGroups = state.sessionGroups.flatMap((g) => {
      if (!g.sessionIds.some((id) => gone.has(id))) return [g];
      groupsChanged = true;
      const sessionIds = g.sessionIds.filter((id) => !gone.has(id));
      return sessionIds.length >= 2 ? [{ ...g, sessionIds }] : [];
    });
    if (pinned.length !== state.pinned.length) store('favilla.pinned', pinned);
    if (groupsChanged) store('favilla.sessionGroups', sessionGroups);
    setState({ sessions: withoutSessionRows(state.sessions, gone), pinned, ...(groupsChanged ? { sessionGroups } : {}) });
    if (state.activeId && gone.has(state.activeId)) actions.newSession();
    const list = [...gone];
    try {
      try {
        await api('/sessions/batch-delete', { body: { ids: list } });
      } catch (e) {
        if (statusOf(e) !== 404 && statusOf(e) !== 405) throw e;
        await Promise.all(list.map((id) => api(`/sessions/${id}`, { method: 'DELETE' })));
      }
    } finally {
      await actions.loadSessions().catch(() => {});
    }
  },

  /** Delete one session. Its row leaves the list at once, its branches hung on what is left of their family. */
  async remove(id: string): Promise<void> {
    if (state.sessions.some((s) => s.id === id)) setState({ sessions: withoutSessionRows(state.sessions, new Set([id])) });
    try {
      await api(`/sessions/${id}`, { method: 'DELETE' });
    } catch (e) {
      await actions.loadSessions().catch(() => {});
      throw e;
    }
    if (state.activeId === id) actions.newSession();
    if (state.pinned.includes(id)) actions.pin(id, false);
    actions.removeFromSessionGroup(id);
    await actions.loadSessions();
  },
};

// ── event reducer ──────────────────────────────────────────────────────────

/**
 * Streamed pieces (a few characters each, dozens a second from every running session at once) are gathered and
 * applied together every 50 ms: one by one, each piece re-rendered the window and re-read the whole reply's
 * markdown, so more threads at work and longer replies made everything slower. Pieces of each part are joined
 * across interleaved streams; other events flush them first. Subscribers see one complete snapshot per batch.
 */
const PIECES = new Set(['stream.text', 'stream.reasoning', 'stream.tool', 'tool.progress']);
type Delta = StreamPiece | Extract<ServerEvent, { type: 'tool.progress' }>;
type Piece = Delta | (Extract<ServerEvent, { type: 'subagent' }> & { event: Delta });
let gathered = new Map<string, Piece[]>();
let gatherTimer: ReturnType<typeof setTimeout> | null = null;

const pieceOf = (e: Piece): Delta => e.type === 'subagent' ? e.event : e;

function joinPiece(before: Delta, after: Delta): Delta | undefined {
  if (before.type === 'tool.progress' && after.type === 'tool.progress') return { ...after, chunk: (before.chunk + after.chunk).slice(-60_000), display: after.display ?? before.display };
  if (before.type !== 'tool.progress' && after.type !== 'tool.progress') {
    if (after.at !== (before.at === undefined ? undefined : before.at + before.delta.length)) return;
    const delta = before.delta + after.delta;
    const offset = before.at === undefined ? {} : { at: before.at };
    if (after.type === 'stream.tool') return { ...after, ...offset, delta, name: after.name ?? (before.type === 'stream.tool' ? before.name : undefined) };
    return { ...after, ...offset, delta };
  }
}

function flushGathered(draftSession?: string): void {
  let pending: Iterable<Piece[]> = gathered.values();
  if (draftSession === undefined) gathered = new Map();
  else {
    // Reconcile the view with its queued deltas without advancing unrelated cards or sessions.
    const drafts: Piece[][] = [];
    for (const [key, pieces] of gathered) {
      const first = pieces[0];
      if (first.sessionId !== draftSession || first.type === 'subagent' || first.type === 'tool.progress') continue;
      gathered.delete(key);
      drafts.push(pieces);
    }
    pending = drafts;
  }
  if (!gathered.size) {
    if (gatherTimer !== null) clearTimeout(gatherTimer);
    gatherTimer = null;
  }
  batch(() => { for (const pieces of pending) for (const e of pieces) applyEvent(e); });
}

/**
 * How often streamed words are drawn, in ms. Each draw parses the reply's Markdown again and renders it: on a phone
 * (remoteMode) a little slower than on the computer still reads as smooth text, at a quarter of the work the old 16 ms
 * cost. The first words of a part are drawn on the next task either way (`first` in onEvent). Read when needed, not at
 * load: the page's mode is settled by then.
 */
export const streamCadenceMs = (): number => (remoteMode ? 64 : 50);
/**
 * While a finger is on the conversation, or what it threw still coasts, the cadence instead: fewer draws leave the
 * scroll its frames. What waits is drawn the moment the conversation rests.
 */
export const STREAM_TOUCH_HOLD_MS = 96;
let restHeld = false;

function streamTick(): void {
  flushGathered();
  requestHeldDraft();
}

/** Draws what is gathered as soon as no finger is on the conversation and nothing coasts. */
function drawAtRest(): void {
  if (restHeld) return;
  restHeld = true;
  whenAllRest(() => {
    restHeld = false;
    if (gatherTimer === null || !gathered.size) return;
    clearTimeout(gatherTimer);
    gatherTimer = null;
    streamTick();
  });
}

function onEvents(eventsList: ServerEvent[]): void {
  batch(() => {
    for (const e of eventsList) onEvent(e, false);
  });
}

function onEvent(e: ServerEvent, replayed = false): void {
  if (PIECES.has(e.type) || (e.type === 'subagent' && PIECES.has(e.event.type))) {
    const piece = e as Piece;
    const d = pieceOf(piece);
    const key = `${piece.sessionId}\0${piece.type === 'subagent' ? piece.callId : ''}\0${d.sessionId}\0${d.type}\0${
      d.type === 'tool.progress' ? d.callId : `${d.messageId}:${d.index}`
    }`;
    const pieces = gathered.get(key) ?? [];
    const previous = pieces.at(-1);
    const joined = previous && joinPiece(pieceOf(previous), d);
    if (joined) pieces[pieces.length - 1] = piece.type === 'subagent' ? { ...piece, event: joined } : joined;
    else pieces.push(piece);
    // Last occurrence order preserves child activity when reasoning and text alternate in the same frame.
    gathered.delete(key);
    gathered.set(key, pieces);
    // Present the start of a text part in the open reply on the next task. Keep coalescing bursts,
    // including anything else arriving in this task, and keep the usual cadence for later text.
    const first = !replayed && !previous && e.type === 'stream.text' && e.sessionId === state.activeId
      && (e.at ?? 0) === 0 && !!e.delta && state.drafts.get(e.messageId)?.parts.has(e.index) === false;
    if (first && gatherTimer !== null) {
      clearTimeout(gatherTimer);
      gatherTimer = null;
    }
    if (gatherTimer === null) {
      const held = !first && anyHandsOn();
      gatherTimer = setTimeout(streamTick, first ? 0 : held ? STREAM_TOUCH_HOLD_MS : streamCadenceMs());
      if (held) drawAtRest();
    }
    return;
  }
  batch(() => {
    if (gathered.size) flushGathered();
    applyEvent(e, replayed);
  });
  if (!replayed) requestHeldDraft();
}

function applyEvent(e: ServerEvent, replayed = false): void {
  eventsHeard++;
  if (creating && 'sessionId' in e && e.sessionId) creating.add(e.sessionId);
  if (e.type === 'server.settings') {
    if (!state.loading) showSettings([e.notice]);
    return;
  }
  if (e.type === 'server.update') {
    setState({ update: e.update });
    return;
  }
  if (e.type === 'server.config') {
    // Settings can change from elsewhere (another window, `favilla config`): take theme, language and defaults too.
    actions.loadProviders().catch(() => {});
    api<Info>('/info')
      .then(updateInfo)
      .catch(() => {});
    // Checking may have been turned on or off.
    if (state.update) void refreshUpdate();
    return;
  }
  if (e.type === 'session.replaced') {
    followReplacement(e.sessionId, e.replacement).catch(() => {});
    return;
  }
  if (sessionObservers.size) {
    let event: SessionEvent = e;
    for (;;) {
      for (const observer of sessionObservers) if (observer.id === event.sessionId) observer.event(event);
      if (event.type !== 'subagent') break;
      event = event.event;
    }
  }
  const request = viewRequests.get(e.sessionId);
  if (request) observeViewEvent(request, e);
  const warm = warms.get(e.sessionId);
  if (warm) warm.stale = true;
  const s = state;
  notifyAway(e, s.sessions, s.info?.config.language, (id) => void actions.open(id));
  if (e.type === 'meta') {
    setState((st) => ({ sessions: st.sessions.map((x) => (x.id === e.meta.id ? { ...x, ...e.meta } : x)) }));
  }
  if (e.type === 'turn.end' || e.type === 'turn.start') {
    // Sub-agents still at work in the background keep the session marked as working after its turn.
    const live = e.type === 'turn.start' || liveIn(s, e.sessionId).background.length ? 'running' : null;
    setState((st) => ({ sessions: st.sessions.map((x) => (x.id === e.sessionId ? { ...x, live, updated: Date.now() } : x)) }));
    if (e.type === 'turn.start' && !s.sessions.some((x) => x.id === e.sessionId)) actions.loadSessions().catch(() => {});
  }
  // Waiting on an approval or a question shows in the list, so the session is found from another one, and so does
  // compacting. Plain running is left to the turn's start and end, which mark it already.
  if (e.type === 'status') {
    const was = s.sessions.find((x) => x.id === e.sessionId)?.live;
    const marked = was === 'waiting' || was === 'compacting';
    const live =
      e.status === 'waiting' || e.status === 'compacting' ? e.status
      : !marked ? was
      : e.status === 'running' || liveIn(s, e.sessionId).background.length ? 'running'
      : null;
    if (was !== undefined && live !== was) setState((st) => ({ sessions: st.sessions.map((x) => (x.id === e.sessionId ? { ...x, live: live ?? null } : x)) }));
  }
  if (e.type === 'background') {
    const live = e.running.length || liveIn(s, e.sessionId).turnStarted !== null ? 'running' : null;
    setState((st) => ({ sessions: st.sessions.map((x) => (x.id === e.sessionId ? { ...x, live } : x)) }));
  }
  if (e.type === 'shell.jobs' && jobsShape(liveIn(s, e.sessionId).shellJobs) === jobsShape(e.jobs)) quietJobs(e.sessionId, e.jobs);
  else if (LIVE_EVENTS.has(e.type) && e.sessionId) {
    if (e.sessionId === s.activeId) setState(applyLive(liveOf(s), e));
    else {
      const before = s.lives.get(e.sessionId);
      const after = applyLive(before ?? EMPTY_LIVE(), e);
      if (after !== before) setState({ lives: new Map(s.lives).set(e.sessionId, after) });
    }
  }
  if (!s.session || e.sessionId !== s.session.meta.id) return;
  const view = s.session;
  switch (e.type) {
    case 'status':
      // Idle again with the message drawn as it was sent still there: it never went in, and the server hands it back.
      setState({ session: { ...view, status: e.status, statusDetail: e.detail, ...(e.status === 'idle' && view.preparing?.local ? { preparing: null } : {}) } });
      break;
    case 'preparing':
      setState({ session: { ...view, preparing: e.text === null ? null : { text: e.text, images: e.images ?? 0, attachments: e.attachments } } });
      break;
    case 'message.added': {
      // The HTTP view can overtake the stream and already have this message.
      if (view.messages.some((m) => m.id === e.message.id)) break;
      const results = new Map(s.results);
      for (const p of e.message.parts) if (p.type === 'tool_result') results.set(p.callId, p);
      const activeStart = e.message.origin === 'compaction' ? view.messages.length : view.activeStart;
      // The user's message is in: the one drawn as it was sent goes. One the server gets ready goes with its own event.
      const sent = e.message.origin === 'user' && view.preparing?.local ? { preparing: null } : {};
      setState({ session: { ...view, ...sent, messages: [...view.messages, e.message], activeStart }, results });
      break;
    }
    case 'tool.end': {
      const results = new Map(s.results);
      results.set(e.callId, e.result);
      setState({ results });
      break;
    }
    case 'permission.request':
      if (replayed && view.pending.permissions.some((p) => p.id === e.request.id)) break;
      setState({ session: { ...view, pending: { ...view.pending, permissions: [...view.pending.permissions, e.request] } } });
      break;
    case 'permission.resolved':
      setState({ session: { ...view, pending: { ...view.pending, permissions: view.pending.permissions.filter((p) => p.id !== e.id) } } });
      break;
    case 'question.request':
      if (replayed && view.pending.questions.some((q) => q.id === e.request.id)) break;
      setState({ session: { ...view, pending: { ...view.pending, questions: [...view.pending.questions, e.request] } } });
      break;
    case 'question.resolved':
      setState({ session: { ...view, pending: { ...view.pending, questions: view.pending.questions.filter((q) => q.id !== e.id) } } });
      break;
    case 'plan.request':
      if (replayed && view.pending.plans.some((p) => p.id === e.id)) break;
      setState({ session: { ...view, pending: { ...view.pending, plans: [...view.pending.plans, { id: e.id, plan: e.plan }] } } });
      break;
    case 'plan.resolved':
      setState({ session: { ...view, pending: { ...view.pending, plans: view.pending.plans.filter((p) => p.id !== e.id) } } });
      break;
    case 'todos':
      setState({ session: { ...view, todos: e.todos } });
      break;
    case 'usage':
      setState({ session: { ...view, usage: e.usage } });
      break;
    case 'meta':
      setState({ session: { ...view, meta: e.meta } });
      if (e.meta.model !== view.model.id) actions.refreshSession().catch(() => {});
      break;
    case 'checkpoint':
      setState({ session: { ...view, turns: view.turns.includes(e.turn) ? view.turns : [...view.turns, e.turn] } });
      break;
    case 'notice': {
      const lang = resolveLang(state.info?.config.language);
      // A notice without a key is still looked up: a server older than its keys sent the engine's sentence as is.
      const text = e.key ? fill(translate(lang, e.key), e.arg ?? '') : translate(lang, e.text);
      toast(text, e.level);
      // A retry notice ("trying again (2/3)") speaks for the turn under way: it goes when the turn ends.
      if (e.key && /^\d+\/\d+$/.test(e.arg ?? '')) retryToasts.add(errorText(text));
      break;
    }
    case 'held':
      setState({ session: { ...view, held: e.model } });
      break;
    case 'queue': {
      // A message the window thought would start a turn waits in the queue instead: the queue shows it.
      const local = view.preparing?.local ? view.preparing.text : undefined;
      const queuedThere = local !== undefined && e.items.some((q) => q.text === local) ? { preparing: null } : {};
      setState({ session: { ...view, queued: e.items, ...queuedThere }, ...(e.returned?.length ? returnToComposer(e.returned, e.sessionId) : {}) });
      break;
    }
    case 'model':
      // Other thinking levels or another window for the same model: the composer and the ruler follow.
      if (e.model.ref === view.model.ref) setState({ session: { ...view, model: { ...view.model, ...e.model } } });
      break;
    case 'compaction':
      if (e.phase === 'failed' && e.error) toast(fill(translate(resolveLang(state.info?.config.language), 'Compaction failed: {n}'), errorText(e.error)), 'warn');
      if (e.phase === 'pruned') toast(fill(translate(resolveLang(state.info?.config.language), 'Trimmed {n} old tool outputs to keep the context lean; recall brings any of them back.'), e.count ?? 0), 'info');
      break;
    case 'turn.end': {
      // Said once, at the end of the conversation (Timeline's Failed): the same words in a toast at the top covered
      // the header on a phone, and the next reply when it came within the toast's time.
      // A retry notice left over from the last try had stood beside the failure line for a second or more.
      // The toast holds the error as toast() said it.
      const said = e.reason === 'error' && e.error ? errorText(e.error) : null;
      setState((x) => ({ toasts: x.toasts.filter((t) => !retryToasts.has(t.text) && t.text !== said) }));
      retryToasts.clear();
      break;
    }
  }
}

/**
 * Waiting messages taken back into a session's draft, oldest first: the words typed, the pastes as chips, the pictures
 * as attachments. The draft's own text is kept as it is, after the words that come back.
 */
function intoDraft(sessionId: string, items: { text: string; images: ReturnedImage[] }[]): void {
  const slot = composerDraft(sessionId);
  const taken = items.map((i) => takePasted(i.text));
  const words = taken.map((x) => typedPart(x.text).trim()).filter(Boolean).join('\n\n');
  const pastes = taken.flatMap((x) => x.pastes);
  const images = items.flatMap((i) => i.images).filter((i) => i.data || i.url).map((i) => ({ mediaType: i.mediaType, data: i.data, name: i.name ?? 'image', ...(i.data ? {} : { url: i.url }) }));
  if (words) editComposerDraft(slot, 'text', (tx) => (tx.trim() ? `${words}\n\n${tx}` : words));
  if (pastes.length) editComposerDraft(slot, 'pastes', (xs) => [...pastes, ...xs]);
  if (images.length) editComposerDraft(slot, 'images', (xs) => [...images, ...xs]);
}

/** The texts of the retry notices shown during the open session's turn, cleared when it ends. */
const retryToasts = new Set<string>();
