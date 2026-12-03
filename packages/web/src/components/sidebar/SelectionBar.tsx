import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { actions, toast, useStore } from '../../lib/store';
import { count, fill, useT } from '../../lib/i18n';
import { chooseAll, endSelection, folderRows, useSelection } from '../../lib/useSweepSelect';
import { PushPinSlash, SelectionAll, Stack, Trash, X } from '../icons';
import { Menu, type MenuEntry } from '../ui/Menu';
import { anchorOf, type Anchor } from '../ui/Popover';
import { groupLabel } from './SessionBundle';

/**
 * The line over the sidebar's foot while sessions are being chosen: how many, Select all (pressed, it clears), Move to
 * a group of the folder, Fold, Unpin when pinned ones are among them, Delete, and Cancel; the buttons but Fold are
 * marks with their words in the tip, so the count keeps its room in the sidebar's width. Delete asks once, in the same line:
 * "Delete 3?" with Cancel and Delete. Escape takes back the question first, then the choice.
 */
export function SelectionBar({ listRef }: { listRef: RefObject<HTMLElement | null> }) {
  const t = useT();
  const selecting = useSelection((s) => s.selecting);
  const folder = useSelection((s) => s.folder);
  const chosen = useSelection((s) => s.ids);
  const sessions = useStore((s) => s.sessions);
  const groups = useStore((s) => s.sessionGroups);
  const pinned = useStore((s) => s.pinned);
  const moveBtn = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState<Anchor | null>(null);
  const [asking, setAsking] = useState(false);
  // Only sessions still listed count: one deleted while chosen is gone from the choice.
  const ids = useMemo(() => {
    const here = new Set(sessions.map((s) => s.id));
    return [...chosen].filter((id) => here.has(id));
  }, [chosen, sessions]);
  const targets = useMemo(() => (folder ? groups.filter((g) => g.folder === folder) : []), [groups, folder]);
  const n = ids.length;
  const pinnedHere = useMemo(() => ids.filter((id) => pinned.includes(id)), [ids, pinned]);

  // The question is about this choice: a choice that ends or empties takes it back.
  useEffect(() => {
    if (!selecting || n === 0) setAsking(false);
  }, [selecting, n]);
  // Escape answers the question before the sidebar's own Escape ends the choice (useSweepSelect skips a handled key).
  useEffect(() => {
    if (!asking) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      e.stopPropagation();
      setAsking(false);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [asking]);

  if (!selecting || !folder) return null;

  if (asking) {
    const remove = () => {
      const gone = [...ids];
      setAsking(false);
      endSelection();
      actions.deleteSessions(gone).catch((e) => toast(String(e), 'error'));
    };
    const question = count(t, n, 'Delete {n} session?', 'Delete {n} sessions?');
    return (
      <div className="side-select is-asking" role="alertdialog" aria-label={question}>
        <span className="side-select-count num" aria-live="assertive">
          {question}
        </span>
        <button type="button" className="side-select-btn is-quiet" autoFocus onClick={() => setAsking(false)}>
          {t('Cancel')}
        </button>
        <button type="button" className="side-select-btn is-danger" onClick={remove}>
          {t('Delete')}
        </button>
      </div>
    );
  }

  const rows = () => (listRef.current ? folderRows(listRef.current, folder).map((el) => el.dataset.selectId!) : []);
  // "Clear" once every row in view is chosen; "Select all" until then.
  const visible = rows();
  const all = visible.length > 0 && visible.every((id) => chosen.has(id));
  const fold = () => {
    actions.groupSessions(ids);
    endSelection();
  };
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const entries: MenuEntry[] = targets.map((g) => {
    const lead = g.sessionIds.map((id) => byId.get(id)).filter((s) => !!s).sort((a, b) => b!.updated - a!.updated)[0];
    return {
      id: g.id,
      label: groupLabel(g, lead, t),
      icon: <Stack size={16} />,
      onSelect: () => {
        actions.groupSessions(ids, { groupId: g.id });
        endSelection();
      },
    };
  });
  return (
    <div className="side-select" role="toolbar" aria-label={t('Select sessions')}>
      <span className="side-select-count num" aria-live="polite">
        {fill(t('{n} selected'), n)}
      </span>
      <button
        type="button"
        className="side-select-btn is-icon is-all"
        aria-pressed={all}
        aria-label={all ? t('Clear') : t('Select all')}
        data-tip={all ? t('Clear') : t('Select all')}
        onClick={() => (all ? chooseAll([], folder) : chooseAll(visible, folder))}
      >
        <SelectionAll size={15} weight={all ? 'fill' : 'regular'} />
      </button>
      {targets.length > 0 && n >= 1 && (
        <>
          <button
            ref={moveBtn}
            type="button"
            className="side-select-btn is-icon"
            aria-haspopup="menu"
            aria-expanded={!!menu}
            aria-label={t('Move to group')}
            data-tip={t('Move to group')}
            onClick={() => setMenu(menu ? null : anchorOf(moveBtn.current!))}
          >
            <Stack size={15} />
          </button>
          {menu && <Menu anchor={menu} placement="top-start" ignore={moveBtn.current} entries={[{ kind: 'label', label: t('Move to…') }, ...entries]} onClose={() => setMenu(null)} />}
        </>
      )}
      {n >= 2 && (
        <button type="button" className="side-select-btn is-primary" aria-label={fill(t('Fold ({n})'), n)} data-tip={t('Fold selected')} onClick={fold}>
          {fill(t('Fold ({n})'), n)}
        </button>
      )}
      {pinnedHere.length > 0 && (
        <button type="button" className="side-select-btn is-icon" aria-label={t('Unpin')} data-tip={t('Unpin')} onClick={() => actions.unpinSessions(pinnedHere)}>
          <PushPinSlash size={15} />
        </button>
      )}
      <button type="button" className="side-select-btn is-icon is-delete" disabled={n === 0} aria-label={t('Delete')} data-tip={t('Delete')} onClick={() => setAsking(true)}>
        <Trash size={15} />
      </button>
      <button type="button" className="icon-btn is-small side-select-cancel" aria-label={t('Cancel')} onClick={endSelection}>
        <X size={14} />
      </button>
    </div>
  );
}
