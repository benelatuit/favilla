import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { warmOn } from '../lib/warm';
import { actions, folderKey, setUi, toast, useStore } from '../lib/store';
import { count, fill, resolveLang, useT } from '../lib/i18n';
import { age, folderName, plainTitle, shortPath } from '../lib/format';
import { copyText } from '../lib/clipboard';
import { resetIn, windowName } from '../lib/plan';
import { api } from '../lib/api';
import type { FolderCheck, SessionListItem, SessionSearch } from '../lib/types';
import { useLiveGenerations, type BranchFamily, type BranchTreeNode } from '../lib/branchTree';
import { folderEntries, SHOWN, shownEntries } from '../lib/sidebar-groups';
import { useSelection, useSweepSelect } from '../lib/useSweepSelect';
import { ArrowSquareOut, CaretRight, Check, Copy, DeviceMobile, DotsThree, Eye, FolderPlus, GearSix, GitBranch, MagnifyingGlass, NotePencil, PushPin, Question, X } from './icons';
import { Pen } from './Pen';
import { fileManagerLabel, pickFolder, revealFolder } from './Folders';
import { sessionEntries } from './contextMenu';
import { Menu, type MenuEntry } from './ui/Menu';
import { anchorOf, type Anchor } from './ui/Popover';
import { NARROW, setLayout, useMedia } from '../lib/layout';
import { SessionBundle } from './sidebar/SessionBundle';
import { SelectionBar } from './sidebar/SelectionBar';

function RenameField({ s }: { s: SessionListItem }) {
  const t = useT();
  const done = (value: string | null) => {
    setUi({ renaming: null });
    const next = value?.trim();
    if (next && next !== s.title) actions.rename(s.id, next).catch((e) => toast(String(e), 'error'));
  };
  return (
    <input
      className="side-rename"
      autoFocus
      defaultValue={plainTitle(s.title)}
      aria-label={t('Rename')}
      onFocus={(e) => e.target.select()}
      onBlur={(e) => done(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur();
        if (e.key === 'Escape') done(null);
      }}
    />
  );
}

/** A session at work: the list says 'idle' too, for one that is open and doing nothing. */
const busy = (live: string | null) => live === 'running' || live === 'compacting';

const SessionRow = memo(function SessionRow({
  s,
  active,
  onNavigate,
  hint,
  snippet,
  node,
  liveGen,
  treeFolded,
  onToggleTree,
  folder,
}: {
  s: SessionListItem;
  active: boolean;
  onNavigate: () => void;
  hint?: string;
  /** Where a search found the words in the session's messages, for a row its title and folder do not match. */
  snippet?: string;
  node?: BranchTreeNode;
  /** Live generations of every listed session (useLiveGenerations): a row shows itself a branch only by this. */
  liveGen: ReadonlyMap<string, number>;
  treeFolded?: boolean;
  onToggleTree?: () => void;
  /** The folder (folderKey) a row in a folder's list is in: such a row can be chosen with others of its folder. */
  folder?: string;
}) {
  const t = useT();
  // 0: not choosing in this row's folder; 1: choosing, this row not chosen; 2: chosen.
  const chosen = useSelection((sel) => (folder && sel.selecting && sel.folder === folder ? (sel.ids.has(s.id) ? 2 : 1) : 0));
  const lang = useStore((st) => resolveLang(st.info?.config.language));
  const renaming = useStore((st) => st.ui.renaming === s.id);
  const more = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState<Anchor | null>(null);
  const title = plainTitle(s.title) || t('Untitled session');
  const nested = !!node && node.depth > 0;
  // Counted across every listed session, not the rows of this folder or search: a branch whose family is all gone is
  // no branch, and one whose parent is pinned above still is.
  const gen = liveGen.get(s.id) ?? 0;
  const parentTitle = s.branchOf ? plainTitle(s.branchOf.title) || t('Untitled session') : '';
  const branchTip = s.branchOf && (nested || gen > 0)
    ? nested
      ? gen > 1
        ? `${fill(t('Branch {n}'), node.locus)} · ${fill(t('Gen {n}'), gen)} · ${fill(t('Branch of {n}'), parentTitle)}`
        : `${fill(t('Branch #{n}'), node.locus)} · ${fill(t('Branch of {n}'), parentTitle)}`
      : gen > 1
        ? `${fill(t('Gen {n}'), gen)} · ${fill(t('Branch of {n}'), parentTitle)}`
        : fill(t('Branch of {n}'), parentTitle)
    : undefined;
  const totalBranches = node?.totalBranches ?? 0;
  const treeTip = totalBranches > 0 ? count(t, totalBranches, '{n} branch', '{n} branches') : undefined;
  const open = () => {
    actions.open(s.id).catch((e) => toast(String(e), 'error'));
    onNavigate();
  };
  const tail =
    s.live === 'waiting' ? (
      <span className="side-live is-waiting" aria-label={t('Waiting for you')} data-tip={t('Waiting for you')}>
        <Question size={12} weight="bold" />
      </span>
    ) : busy(s.live) ? (
      <span className="side-live" aria-label={s.live === 'compacting' ? t('Compacting context') : t('Working')}>
        <Pen mode={s.live === 'compacting' ? 'fold' : 'write'} width={12} />
      </span>
    ) : (
      <span className="side-time num">{age(s.updated, lang)}</span>
    );
  return (
    <div
      className={`side-item ${active ? 'is-active' : ''} ${menu ? 'is-menu' : ''} ${nested ? 'is-branch' : ''} ${node?.sameTitleAsParent ? 'is-same-title' : ''} ${chosen ? 'is-selecting' : ''} ${chosen === 2 ? 'is-selected' : ''}`}
      data-ctx={s.home ? undefined : 'session'}
      data-id={s.id}
      data-title={title}
      data-select-id={folder && !s.home ? s.id : undefined}
      data-folder-key={folder && !s.home ? folder : undefined}
    >
      {chosen > 0 && (
        <span className="side-check" aria-hidden>
          {chosen === 2 && <Check size={10} weight="bold" />}
        </span>
      )}
      {renaming ? (
        <RenameField s={s} />
      ) : (
        <>
          <button
            type="button"
            className={`side-open ${snippet ? 'has-snippet' : ''}`}
            aria-current={active ? 'page' : undefined}
            aria-pressed={chosen ? chosen === 2 : undefined}
            {...(active ? {} : warmOn(s.id))}
            onClick={open}
            onDoubleClick={() => !s.home && setUi({ renaming: s.id })}
          >
            {nested ? (
              <>
                <span className="side-rails" aria-hidden>
                  {node.rails.map((r, i) => (
                    <span key={i} className={`side-rail is-${r}`} />
                  ))}
                </span>
                <span className="side-fork-tag num" data-tip={branchTip}>
                  {node.locus}
                </span>
              </>
            ) : (
              gen > 0 && (
                <span className={`side-branch ${gen > 1 ? 'is-multi num' : ''}`} data-tip={branchTip}>
                  <GitBranch size={12} />
                  {gen > 1 && <span>{gen}</span>}
                </span>
              )
            )}
            {s.home && (
              <span className="side-branch" data-tip={fill(t('Read-only, from {n}'), s.home)}>
                <Eye size={12} />
              </span>
            )}
            {snippet ? (
              <span className="side-text">
                <span className="side-line">
                  <span className="side-title">{title}</span>
                  {hint && <span className="side-hint">{hint}</span>}
                </span>
                <span className="side-snippet">{snippet}</span>
              </span>
            ) : (
              <>
                <span className="side-title">{title}</span>
                {hint && <span className="side-hint">{hint}</span>}
              </>
            )}
            {!totalBranches && tail}
          </button>
          {totalBranches > 0 && onToggleTree && (
            <>
              <button
                type="button"
                className={`side-tree-toggle num ${treeFolded ? 'is-folded' : ''}`}
                aria-expanded={!treeFolded}
                aria-label={treeTip}
                data-tip={treeTip}
                onClick={onToggleTree}
              >
                <GitBranch size={11} />
                <span>{totalBranches}</span>
              </button>
              <span className="side-tail" onClick={open}>
                {tail}
              </span>
            </>
          )}
        </>
      )}
      {!renaming && !s.home && (
        <button ref={more} type="button" className="icon-btn is-small side-more" aria-label={t('More')} onClick={() => setMenu(menu ? null : anchorOf(more.current!))}>
          <DotsThree size={16} weight="bold" />
        </button>
      )}
      {menu && <Menu anchor={menu} placement="bottom-end" ignore={more.current} entries={sessionEntries(s.id, title, t)} onClose={() => setMenu(null)} />}
    </div>
  );
});

/** What is left of each limit of the plan, as the server last reported it; the bar is what is left. */
function PlanUsage() {
  const t = useT();
  const plan = useStore((s) => s.session?.usage.plan);
  if (!plan?.windows?.length) return null;
  return (
    <div className="side-usage" aria-label={t('Plan usage')}>
      {plan.windows.map((w) => {
        const left = Math.max(0, Math.min(100, 100 - w.usedPercent));
        const name = windowName(w, t);
        return (
          <div key={w.minutes} className={`usage-row ${left < 15 ? 'is-low' : ''}`} data-tip={`${name}: ${fill(t('{n}% used'), Math.round(w.usedPercent))}${w.resetAt ? ` · ${resetIn(w.resetAt, t)}` : ''}`}>
            <span className="usage-label">{name}</span>
            <span className="usage-track">
              <span className="usage-fill" style={{ transform: `scaleX(${left / 100})` }} />
            </span>
            <span className="usage-value num">{fill(t('{n}% left'), Math.round(left))}</span>
          </div>
        );
      })}
    </div>
  );
}

/** A family's rows: its root, and its branches unless the root's toggle folded them (never with the open one among them). */
function familyRows(f: BranchFamily, ctx: { activeId: string | null; folder: string; foldedTrees: Record<string, boolean>; toggle: (id: string, folded: boolean) => void; onNavigate: () => void; snippets: Readonly<Record<string, string>>; liveGen: ReadonlyMap<string, number> }) {
  const activeInsideBranch = f.nodes.slice(1).some((n) => n.item.id === ctx.activeId);
  const treeFolded = !activeInsideBranch && (ctx.foldedTrees[f.root.id] ?? false);
  const visibleNodes = treeFolded ? [f.nodes[0]] : f.nodes;
  const toggleTree = f.totalBranches > 0 ? () => ctx.toggle(f.root.id, !treeFolded) : undefined;
  return visibleNodes.map((n) => (
    <SessionRow
      key={n.item.id}
      s={n.item}
      node={n}
      liveGen={ctx.liveGen}
      folder={ctx.folder}
      active={n.item.id === ctx.activeId}
      snippet={ctx.snippets[n.item.id]}
      treeFolded={n.depth === 0 ? treeFolded : undefined}
      onToggleTree={n.depth === 0 ? toggleTree : undefined}
      onNavigate={ctx.onNavigate}
    />
  ));
}

/**
 * One folder in the sidebar: its name folds it, its sessions under it, newest first. Sessions the user folded into a
 * group are one row among them, at the place of the group's newest session, and count as one toward "Show more".
 */
const FolderGroup = memo(function FolderGroup({
  path,
  folderKey: fk,
  items,
  current,
  folded,
  searching,
  snippets,
  activeId,
  liveGen,
  onNavigate,
}: {
  path: string;
  folderKey: string;
  items: SessionListItem[];
  current: boolean;
  folded: boolean;
  searching: boolean;
  /** Sessions found by the words in their messages alone, with the line each was found in. */
  snippets: Readonly<Record<string, string>>;
  activeId: string | null;
  liveGen: ReadonlyMap<string, number>;
  onNavigate: () => void;
}) {
  const t = useT();
  const [all, setAll] = useState(false);
  const [foldedTrees, setFoldedTrees] = useState<Record<string, boolean>>({});
  const more = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState<Anchor | null>(null);
  const sessionGroups = useStore((s) => s.sessionGroups);
  const groups = useMemo(() => sessionGroups.filter((g) => g.folder === fk), [sessionGroups, fk]);
  const name = folderName(path);
  const working = items.filter((s) => busy(s.live) || s.live === 'waiting').length;
  const entries = useMemo(() => folderEntries(items, groups, activeId, searching ? 'search' : ''), [items, groups, activeId, searching]);
  // The open session's family, and a group with it or with a session at work, stay in view further down than the first few.
  const { shown, hidden: hiddenCount } = shownEntries(entries, all, activeId);
  const ctx = {
    activeId,
    folder: fk,
    foldedTrees,
    toggle: (id: string, f: boolean) => setFoldedTrees((prev) => ({ ...prev, [id]: f })),
    onNavigate,
    snippets,
    liveGen,
  };
  const startHere = () => {
    if (current) actions.newSession();
    else actions.setFolder(path).catch((e) => toast(String(e), 'error'));
    onNavigate();
  };
  const menuEntries: MenuEntry[] = [
    { id: 'new', label: t('New session'), icon: <NotePencil size={16} />, onSelect: startHere },
    { id: 'reveal', label: t(fileManagerLabel()), icon: <ArrowSquareOut size={16} />, onSelect: () => void revealFolder(path, t) },
    { id: 'copy-path', label: t('Copy path'), icon: <Copy size={16} />, onSelect: () => void copyText(path, t) },
    // The current folder stays listed whatever is chosen: removing it would only look broken.
    ...(current ? [] : [{ kind: 'separator' as const }, { id: 'forget', label: t('Remove from the sidebar'), hint: t('Its sessions are kept'), icon: <X size={16} />, onSelect: () => actions.forgetFolder(path) }]),
  ];
  return (
    <section className={`side-group is-folder ${current ? 'is-current' : ''} ${folded ? 'is-folded' : ''}`}>
      <div className={`side-folder-head ${menu ? 'is-menu' : ''}`}>
        <button type="button" className="side-folder-toggle" aria-expanded={!folded} data-tip={shortPath(path, 60)} onClick={() => actions.fold(path, !folded)}>
          <CaretRight size={12} weight="bold" className="side-caret" />
          <span className="side-folder-name">{name}</span>
          {folded && working > 0 && (
            <span className="side-live" aria-label={fill(t('{n} at work'), working)}>
              <Pen width={12} />
            </span>
          )}
        </button>
        <button type="button" className="icon-btn is-small side-folder-act" aria-label={fill(t('New session in {n}'), name)} data-tip={fill(t('New session in {n}'), name)} onClick={startHere}>
          <NotePencil size={14} />
        </button>
        <button ref={more} type="button" className="icon-btn is-small side-folder-act" aria-label={t('More')} onClick={() => setMenu(menu ? null : anchorOf(more.current!))}>
          <DotsThree size={16} weight="bold" />
        </button>
        {menu && <Menu anchor={menu} placement="bottom-end" ignore={more.current} entries={menuEntries} onClose={() => setMenu(null)} />}
      </div>
      {!folded && (
        <>
          {items.length === 0 && <p className="side-folder-empty">{t('No sessions here yet.')}</p>}
          {shown.map((e) =>
            e.kind === 'bundle' ? (
              <SessionBundle key={e.key} group={e.group} items={e.items} hasActive={e.hasActive} liveState={e.liveState}>
                {e.group.folded ? null : e.families.flatMap((f) => familyRows(f, ctx))}
              </SessionBundle>
            ) : (
              familyRows(e.family, ctx)
            ),
          )}
          {entries.length > SHOWN && (
            <button type="button" className="side-show" onClick={() => setAll(!all)}>
              {all ? t('Show fewer') : fill(t('Show {n} more'), hiddenCount)}
            </button>
          )}
        </>
      )}
    </section>
  );
});

const NO_ITEMS: SessionListItem[] = [];
const NO_SNIPPETS: Readonly<Record<string, string>> = Object.freeze({});
const EMPTY_BY_ID: ReadonlyMap<string, SessionListItem> = new Map();

/** A session's title and folder name in lower case, kept per list item: a list that changes one row reads one title again. */
const lowered = new WeakMap<SessionListItem, { title: string; place: string; key: string }>();
function lowerOf(s: SessionListItem): { title: string; place: string; key: string } {
  let v = lowered.get(s);
  if (!v) lowered.set(s, (v = { title: plainTitle(s.title).toLowerCase(), place: folderName(s.cwd).toLowerCase(), key: folderKey(s.cwd) }));
  return v;
}

/** How long typing rests before the sessions' messages are searched on the server. */
const BODY_SEARCH_MS = 180;

/**
 * The sessions whose messages hold the words searched for, from the server, once typing rests; null until then and
 * for an empty search. A search typed on cancels the one before. A server without the search answers nothing here.
 */
function useBodySearch(query: string): { ids: ReadonlySet<string>; snippets: Readonly<Record<string, string>> } | null {
  const q = query.trim();
  const [found, setFound] = useState<{ q: string; ids: ReadonlySet<string>; snippets: Readonly<Record<string, string>> } | null>(null);
  useEffect(() => {
    if (!q) return setFound(null);
    const ctl = new AbortController();
    const timer = setTimeout(() => {
      api<SessionSearch>(`/sessions/search?q=${encodeURIComponent(q)}&limit=100`, { signal: ctl.signal })
        .then((r) => {
          if (!ctl.signal.aborted) setFound({ q, ids: new Set(Array.isArray(r?.ids) ? r.ids : []), snippets: r?.snippets ?? NO_SNIPPETS });
        })
        .catch(() => {});
    }, BODY_SEARCH_MS);
    return () => {
      clearTimeout(timer);
      ctl.abort();
    };
  }, [q]);
  return found && found.q === q ? found : null;
}

/** The sidebar's folders, other than the current one, that are no longer on the disk; asked once each time the list changes. */
function useMissingFolders(recent: string[], current: string): string[] {
  const here = folderKey(current);
  const paths = useMemo(() => recent.filter((f) => folderKey(f) !== here), [recent, here]);
  const asked = paths.join('\n');
  const [missing, setMissing] = useState<string[]>([]);
  useEffect(() => {
    if (!paths.length) return setMissing([]);
    let live = true;
    api<FolderCheck>('/folders/check', { body: { paths } })
      .then((r) => {
        if (!live) return;
        const gone = new Set((Array.isArray(r?.missing) ? r.missing : []).map(folderKey));
        setMissing(paths.filter((f) => gone.has(folderKey(f))));
      })
      .catch(() => live && setMissing([]));
    return () => {
      live = false;
    };
    // `asked`: the same folders in a new array ask nothing again.
  }, [asked]);
  return missing;
}

export const Sidebar = memo(function Sidebar({ onNavigate }: { onNavigate: () => void }) {
  const t = useT();
  const sessions = useStore((s) => s.sessions);
  const activeId = useStore((s) => s.activeId);
  const folder = useStore((s) => s.folder);
  const recent = useStore((s) => s.recent);
  const pinned = useStore((s) => s.pinned);
  const collapsed = useStore((s) => s.collapsed);
  const [query, setQuery] = useState('');
  const narrow = useMedia(NARROW);
  const list = useRef<HTMLElement>(null);
  useSweepSelect(list);
  const body = useBodySearch(query);
  const missing = useMissingFolders(recent, folder);

  // Each folder's list as it was drawn last: a folder whose sessions are the same ones keeps its array, so its group
  // is not drawn again while another folder's session streams or moves.
  const lastLists = useRef(new Map<string, SessionListItem[]>());
  const liveGen = useLiveGenerations(sessions);

  const view = useMemo(() => {
    const q = query.trim().toLowerCase();
    const byFolder = new Map<string, SessionListItem[]>();
    const pins = pinned.length ? new Set(pinned) : null;
    const byId = pinned.length ? new Map(sessions.map((s) => [s.id, s])) : EMPTY_BY_ID;
    let snippets: Record<string, string> | null = null;
    for (const s of sessions) {
      const { key: k, title, place } = lowerOf(s);
      if (q) {
        // Its title or its folder's name at once; the words of its messages once the server has looked.
        const named = title.includes(q) || place.includes(q);
        if (!named && !body?.ids.has(s.id)) continue;
        const line = !named && body?.snippets[s.id];
        if (line) (snippets ??= {})[s.id] = line;
      } else if (pins?.has(s.id)) continue;
      let list = byFolder.get(k);
      if (!list) byFolder.set(k, (list = []));
      list.push(s);
    }
    const kept = lastLists.current;
    const next = new Map<string, SessionListItem[]>();
    for (const [k, items] of byFolder) {
      const was = kept.get(k);
      const same = was && was.length === items.length && was.every((s, i) => s === items[i]);
      const list = same ? was : items;
      byFolder.set(k, list);
      next.set(k, list);
    }
    lastLists.current = next;
    // The folders opened here, in the order they were first opened, then any other with a session at work in it
    // (one started from the phone or the command line). A search goes through every folder's sessions.
    const folders = new Map<string, string>();
    for (const f of recent) if (f && !folders.has(folderKey(f))) folders.set(folderKey(f), f);
    if (folder && !folders.has(folderKey(folder))) folders.set(folderKey(folder), folder);
    for (const s of sessions) {
      const k = lowerOf(s).key;
      if (!folders.has(k) && (q ? byFolder.has(k) : busy(s.live) || s.live === 'waiting')) folders.set(k, s.cwd);
    }
    const groups = [...folders].map(([key, path]) => ({ key, path, items: byFolder.get(key) ?? NO_ITEMS })).filter((g) => !q || g.items.length);
    const top = q || !pinned.length ? NO_ITEMS : pinned.map((id) => byId.get(id)).filter((s): s is SessionListItem => !!s);
    return { groups, top, snippets: snippets ?? NO_SNIPPETS, matches: q ? groups.reduce((n, g) => n + g.items.length, 0) : -1 };
  }, [sessions, query, body, folder, recent, pinned]);
  const here = folderKey(folder);

  return (
    <aside id="sidebar" className="sidebar" aria-label={t('Sessions')}>
      <div className="side-head">
        {/* The shortcuts of the rows that have one are in their tips: printed on the rows, they were more boxes in a
            column of words. */}
        <button
          type="button"
          className="side-new"
          data-tip={fill(t('New session in {n}'), folderName(folder))}
          data-keys="Mod+N"
          onClick={() => {
            actions.newSession();
            onNavigate();
          }}
        >
          <NotePencil size={16} />
          <span>{t('New session')}</span>
        </button>
        <label className="side-search">
          <MagnifyingGlass size={14} />
          <input type="text" placeholder={t('Search sessions')} value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && setQuery('')} />
          {query && (
            <button type="button" className="icon-btn is-small" aria-label={t('Clear')} onClick={() => setQuery('')}>
              <X size={12} />
            </button>
          )}
        </label>
      </div>
      <nav ref={list} className="side-list" aria-label={t('Sessions')}>
        {view.top.length > 0 && (
          <section className="side-group is-pinned">
            <h3>
              <PushPin size={12} />
              {t('Pinned')}
            </h3>
            {view.top.map((s) => (
              <SessionRow key={s.id} s={s} liveGen={liveGen} active={s.id === activeId} onNavigate={onNavigate} hint={folderKey(s.cwd) === here ? undefined : folderName(s.cwd)} />
            ))}
          </section>
        )}
        {/* No match is said once, by the line below, not by a "0 sessions found" over it too. */}
        {view.matches !== 0 && (
          <div className="side-folders-head">
            <h3>{view.matches > 0 ? count(t, view.matches, '{n} session found', '{n} sessions found') : t('Folders')}</h3>
            {view.matches < 0 && (
              <span className="side-folders-acts">
                {missing.length > 0 && (
                  <button
                    type="button"
                    className="side-clean num"
                    data-tip={count(t, missing.length, '{n} folder is no longer on the disk', '{n} folders are no longer on the disk')}
                    onClick={() => {
                      actions.forgetFolders(missing);
                      toast(count(t, missing.length, 'Removed {n} missing folder', 'Removed {n} missing folders'), 'info');
                    }}
                  >
                    {fill(t('Clean missing ({n})'), missing.length)}
                  </button>
                )}
                <button type="button" className="icon-btn is-small" aria-label={t('Open folder…')} data-tip={t('Open folder…')} data-keys="Mod+O" onClick={() => void pickFolder()}>
                  <FolderPlus size={14} />
                </button>
              </span>
            )}
          </div>
        )}
        {view.matches === 0 && <p className="side-empty">{t('No session matches.')}</p>}
        {view.groups.map((g) => (
          <FolderGroup
            key={g.key}
            path={g.path}
            folderKey={g.key}
            items={g.items}
            current={g.key === here}
            folded={view.matches < 0 && collapsed.includes(g.key)}
            searching={view.matches >= 0}
            snippets={view.snippets}
            activeId={activeId}
            liveGen={liveGen}
            onNavigate={onNavigate}
          />
        ))}
      </nav>
      <SelectionBar listRef={list} />
      <footer className="side-foot">
        <PlanUsage />
        {narrow && (
          <button type="button" className="side-settings" onClick={() => setLayout('simple')}>
            <DeviceMobile size={16} />
            <span>{t('Simple layout')}</span>
          </button>
        )}
        <button type="button" className="side-settings" data-tip={t('Settings')} data-keys="Mod+," onClick={() => setUi({ settings: true })}>
          <GearSix size={16} />
          <span>{t('Settings')}</span>
        </button>
      </footer>
    </aside>
  );
});
