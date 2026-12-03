import type { ReactNode } from 'react';
import { CaretRight } from '../icons';

/**
 * One line on the process rail, the same for a tool's step, a run of steps, a look and a thought: the mark in the
 * 28 px slot the rail runs through, the verb at 36 px, what it acted on taking the room left and giving way first,
 * the figures on the right in figures of one width, the caret last. A line with nothing to open is a still line: no
 * caret, and the press does nothing.
 *
 * `verb` left out lets `target` take the verb's column as well (a run's line says what it did in one phrase).
 */
export function ToolRow({
  icon,
  verb,
  target,
  end,
  open,
  expandable = true,
  onToggle,
  className = '',
}: {
  icon: ReactNode;
  verb?: ReactNode;
  target?: ReactNode;
  end?: ReactNode;
  open: boolean;
  expandable?: boolean;
  onToggle?: () => void;
  className?: string;
}) {
  return (
    <button
      type="button"
      className={`step-head ${className}`}
      onClick={() => expandable && onToggle?.()}
      aria-expanded={expandable ? open : undefined}
      disabled={!expandable}
    >
      <span className="step-icon">{icon}</span>
      {verb !== undefined && (
        <span className="step-verb" data-find-skip>
          {verb}
        </span>
      )}
      {target}
      <span className="step-end" data-find-skip>
        {end}
      </span>
      {expandable && <CaretRight size={11} className="step-caret" />}
    </button>
  );
}
