import { useRef, useState } from 'react';
import { actions, getState, setUi, toast, useStore, type State } from '../lib/store';
import { fill, productName, useT } from '../lib/i18n';
import { desktop } from '../lib/desktop';
import { folderName, plainTitle } from '../lib/format';
import { setComposing, setLayout, useComposing } from '../lib/layout';
import type { ToolResultPart } from '../lib/types';
import { ArrowLeft, ChatCenteredText, Compass, DotsThree, Files, GearSix, Question, SidebarSimple, UserCircle } from './icons';
import { FavillaMark } from './LaunchIntro';
import { sessionEntries } from './contextMenu';
import { SessionTitle, useSteadyConnection } from './TitleBar';
import { Menu, type MenuEntry } from './ui/Menu';
import { anchorOf, type Anchor } from './ui/Popover';

/** Back to the list of sessions: leave the open session, or the new one being written. */
export function goHome(): void {
  if (getState().session) actions.newSession();
  setComposing(false);
}

/** Whether a session's steps changed files, by its results: worked out once for each set of results the store holds. */
const changedFiles = new WeakMap<Map<string, ToolResultPart>, boolean>();

/**
 * Whether the open session has files to show: files its steps changed, or files opened from its answers. On a phone
 * they are a tap away in the bar (the work panel's changes, previews and files, as a drawer), not only under each turn.
 */
export function sessionHasFiles(s: Pick<State, 'session' | 'results' | 'activeId'> & { ui: Pick<State['ui'], 'docs'> }): boolean {
  if (!s.session) return false;
  if (s.ui.docs.some((d) => d.owner === s.activeId)) return true;
  let changed = changedFiles.get(s.results);
  if (changed === undefined) {
    changed = false;
    for (const r of s.results.values()) {
      if (r.display?.kind === 'diff' && !r.isError && r.display.files.length) {
        changed = true;
        break;
      }
    }
    changedFiles.set(s.results, changed);
  }
  return changed;
}

/**
 * The simple layout's bar. At home: the name and how many sessions are at work. In a session: back, the title (tap
 * to rename), and under it the folder, model and effort; once the session has files to show, a button for them. Its
 * menu switches to the full layout and opens the settings.
 */
export function SimpleBar() {
  const t = useT();
  const session = useStore((s) => s.session);
  const meta = session?.meta;
  const working = useStore((s) => s.sessions.filter((x) => x.live === 'running' || x.live === 'compacting').length);
  const composing = useComposing();
  const connection = useSteadyConnection();
  const more = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState<Anchor | null>(null);
  const inside = !!session || composing;
  const waiting = session?.status === 'waiting';
  const files = useStore(sessionHasFiles);
  const panel = useStore((s) => s.ui.panel);
  const plan = useStore((s) => (s.session?.meta.mode ?? s.draft.mode ?? 'build') === 'plan');
  const entries: MenuEntry[] = [
    ...(meta ? [...sessionEntries(meta.id, plainTitle(meta.title), t).filter((e) => !('id' in e) || e.id !== 'rename'), { kind: 'separator' as const }] : []),
    ...(inside
      ? [
          {
            id: 'plan',
            label: t('Plan'),
            hint: t('Plans first and changes nothing until you approve'),
            icon: <Compass size={16} />,
            checked: plan,
            onSelect: () => actions.settings({ mode: plan ? 'build' : 'plan' }).catch((err) => toast(String(err), 'error')),
          },
          { kind: 'separator' as const },
        ]
      : []),
    { id: 'style', label: t('Writing style'), icon: <ChatCenteredText size={16} />, onSelect: () => setUi({ settings: 'style' }) },
    { id: 'personas', label: t('Personas'), icon: <UserCircle size={16} />, onSelect: () => setUi({ settings: 'personas' }) },
    { kind: 'separator' as const },
    { id: 'full', label: t('Full layout'), hint: t('As on the computer'), icon: <SidebarSimple size={16} />, onSelect: () => setLayout('full') },
    { id: 'settings', label: t('Settings'), icon: <GearSix size={16} />, onSelect: () => setUi({ settings: true }) },
  ];

  return (
    <header className="titlebar simple-bar">
      {inside ? (
        <button type="button" className="icon-btn simple-back" aria-label={t('Back')} onClick={goHome}>
          <ArrowLeft size={20} />
        </button>
      ) : (
        <FavillaMark size={17} className="simple-mark" />
      )}
      <div className="simple-bar-text">
        {meta ? <SessionTitle /> : <span className="simple-bar-name">{composing ? t('New session') : productName}</span>}
        {meta ? (
          <span className="simple-bar-sub">
            {folderName(meta.cwd)} · {session.model?.name ?? meta.model} · {meta.effort}
          </span>
        ) : (
          !composing && working > 0 && <span className="simple-bar-sub">{fill(t('{n} at work'), working)}</span>
        )}
      </div>
      {waiting && (
        <span className="titlebar-status is-waiting" aria-live="polite">
          <Question size={14} weight="bold" />
          <span>{t('Waiting for you')}</span>
        </span>
      )}
      {connection !== 'open' && (
        <span className="titlebar-status is-offline">{connection === 'unauthorized' && !desktop ? t('This page lost its access') : t('Reconnecting…')}</span>
      )}
      {meta && files && (
        <button
          type="button"
          className={`icon-btn simple-files${panel ? ' is-on' : ''}`}
          aria-label={t('Files')}
          aria-pressed={panel}
          onClick={() => setUi({ panel: !panel })}
        >
          <Files size={20} />
        </button>
      )}
      <button ref={more} type="button" className="icon-btn" aria-label={t('More')} onClick={() => setMenu(menu ? null : anchorOf(more.current!))}>
        <DotsThree size={20} weight="bold" />
      </button>
      {menu && <Menu anchor={menu} placement="bottom-end" ignore={more.current} entries={entries} onClose={() => setMenu(null)} />}
    </header>
  );
}
