import type { ComponentType, ReactNode } from 'react';
import { useT } from '../../lib/i18n';
import { X } from '../icons';

/**
 * The parts every document shown beside the conversation shares (a file, a picture, a turn's changes), so they lie on
 * one plane with the panel's own tabs and differ only in what they show.
 *
 * In the side panel the document's tab already names it and closes it, so all it has over its content is one quiet
 * line: where it is and what it is on the left, the few tools it has on the right. Over the page (a phone, or under a
 * sheet) it is a sheet of its own, and a title line with its name and a cross comes first.
 */

/** The title line of a document opened over the page: its icon, its name, and the cross that closes it. */
export function DocTitle({ icon: Icon, name, onClose, children }: { icon: ComponentType<{ size?: number; className?: string }>; name: string; onClose: () => void; children?: ReactNode }) {
  const t = useT();
  return (
    <header className="doc-title">
      <Icon size={16} className="doc-title-icon" />
      <h2 className="doc-title-name">{name}</h2>
      {children}
      <button type="button" className="icon-btn is-small doc-title-close" aria-label={t('Close')} data-tip={t('Close')} data-keys="Esc" onClick={onClose}>
        <X size={16} />
      </button>
    </header>
  );
}

/**
 * The line over a document's content. `folder` is shown as plain text (a right click on it has the file's own menu:
 * open, show in its folder, copy the path); `at` is the line it was opened at; `facts` follow, each set apart by a dot, and
 * `lead` after them for what is more than words (a turn's +12 −3). All on one line, the folder giving way first.
 */
export function DocBar({ folder, path, at, facts, lead, children }: { folder?: string; path?: string; at?: string; facts?: (string | false | null | undefined)[]; lead?: ReactNode; children?: ReactNode }) {
  const said = (facts ?? []).filter((f): f is string => !!f);
  return (
    <div className="doc-bar">
      {/* The folder shown with the tab's name says the path; the cleaned path comes on hover only when the bar cuts it. */}
      <div className="doc-bar-where" {...(path ? { 'data-ctx': 'file', 'data-path': path, 'data-tip-cut': path } : {})}>
        {folder && <span className="doc-bar-folder mono">{folder}/</span>}
        {at && <span className="doc-bar-at">{at}</span>}
        {said.map((f, i) => (
          <span key={i} className="doc-bar-fact num">
            {f}
          </span>
        ))}
        {lead}
      </div>
      {children && <div className="doc-bar-tools">{children}</div>}
    </div>
  );
}

/** Two or three ways to see a document, as words in the bar: the one shown in ink and underlined, as the tabs are. */
export function ViewSwitch<V extends string>({ value, options, onChange, label }: { value: V; options: { value: V; label: string }[]; onChange: (v: V) => void; label: string }) {
  return (
    <div className="view-switch" role="group" aria-label={label}>
      {options.map((o) => (
        <button key={o.value} type="button" className={`view-switch-btn${o.value === value ? ' is-on' : ''}`} aria-pressed={o.value === value} onClick={() => onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}
