import { memo, useRef, useState, type ReactNode } from 'react';
import { actions, setUi, useStore } from '../../lib/store';
import { count, useT } from '../../lib/i18n';
import { plainTitle } from '../../lib/format';
import type { BundleLive } from '../../lib/sidebar-groups';
import type { SessionFoldGroup, SessionListItem } from '../../lib/types';
import { CaretRight, DotsThree, Question, Stack } from '../icons';
import { Pen } from '../Pen';
import { Menu } from '../ui/Menu';
import { anchorOf, type Anchor } from '../ui/Popover';
import { groupEntries } from '../contextMenu';

/** What a group is called: the name the user gave it, or its newest session's title. */
export function groupLabel(group: SessionFoldGroup, lead: SessionListItem | undefined, t: (k: string) => string): string {
  return group.title || plainTitle(lead?.title ?? '') || t('Untitled session');
}

function GroupRename({ group, label }: { group: SessionFoldGroup; label: string }) {
  const t = useT();
  const done = (value: string | null) => {
    setUi({ renaming: null });
    if (value !== null && value.trim() !== (group.title ?? '')) actions.renameSessionGroup(group.id, value);
  };
  return (
    <input
      className="side-rename"
      autoFocus
      defaultValue={group.title ?? label}
      aria-label={t('Group name')}
      onFocus={(e) => e.target.select()}
      onBlur={(e) => done(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur();
        if (e.key === 'Escape') {
          // Escape is the field's: a choice of sessions around it stays as it is.
          e.stopPropagation();
          done(null);
        }
      }}
    />
  );
}

/**
 * Sessions the user folded together, inside their folder: one row at a session's place, newest session's time, and
 * opened, its sessions under a thin guide line. It stays folded when the open session is in it, and says so, and says
 * when one of its sessions is at work or waiting.
 */
export const SessionBundle = memo(function SessionBundle({
  group,
  items,
  hasActive,
  liveState,
  children,
}: {
  group: SessionFoldGroup;
  items: SessionListItem[];
  hasActive: boolean;
  liveState: BundleLive;
  children: ReactNode;
}) {
  const t = useT();
  const renaming = useStore((st) => st.ui.renaming === group.id);
  const more = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState<Anchor | null>(null);
  const label = groupLabel(group, items[0], t);
  const folded = group.folded;
  const sessions = count(t, items.length, '{n} session', '{n} sessions');
  return (
    <div className={`side-bundle ${folded ? 'is-folded' : ''} ${hasActive ? 'is-has-active' : ''}`} data-group-id={group.id}>
      <div className={`side-bundle-head ${menu ? 'is-menu' : ''}`} data-ctx="session-group" data-group-id={group.id}>
        {renaming ? (
          <GroupRename group={group} label={label} />
        ) : (
          <button
            type="button"
            className="side-bundle-toggle"
            aria-expanded={!folded}
            aria-label={`${label}, ${sessions}`}
            onClick={() => actions.foldSessionGroup(group.id, !folded)}
            onDoubleClick={() => setUi({ renaming: group.id })}
          >
            <CaretRight size={11} weight="bold" className="side-bundle-caret" />
            <Stack size={13} className="side-bundle-mark" />
            <span className="side-bundle-title">{label}</span>
            {liveState === 'waiting' ? (
              <span className="side-live is-waiting" aria-label={t('Waiting for you')} data-tip={t('Waiting for you')}>
                <Question size={12} weight="bold" />
              </span>
            ) : liveState === 'running' ? (
              <span className="side-live" aria-label={t('Working')}>
                <Pen width={12} />
              </span>
            ) : null}
            <span className="side-bundle-count num" aria-hidden>
              {items.length}
            </span>
          </button>
        )}
        {!renaming && (
          <button ref={more} type="button" className="icon-btn is-small side-more" aria-label={t('More')} onClick={() => setMenu(menu ? null : anchorOf(more.current!))}>
            <DotsThree size={16} weight="bold" />
          </button>
        )}
        {menu && <Menu anchor={menu} placement="bottom-end" ignore={more.current} entries={groupEntries(group.id, t)} onClose={() => setMenu(null)} />}
      </div>
      {!folded && <div className="side-bundle-body">{children}</div>}
    </div>
  );
});
