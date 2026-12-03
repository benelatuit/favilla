import { useEffect, useRef } from 'react';
import { fill, useT } from '../../lib/i18n';
import { MAX_MATCHES, parseLineJump } from '../../lib/filePreview';
import { CaretDown, CaretUp, MagnifyingGlass, X } from '../icons';

/**
 * Find in the file shown, under its header: the words, where the current match is among all of them, previous and
 * next (Shift+Enter and Enter), Esc to close. `:120` goes to line 120 on Enter instead.
 */
export function FileFind({
  query,
  total,
  at,
  onQuery,
  onStep,
  onJump,
  onClose,
}: {
  query: string;
  total: number;
  at: number;
  onQuery: (q: string) => void;
  onStep: (dir: 1 | -1) => void;
  onJump: (line: number) => void;
  onClose: () => void;
}) {
  const t = useT();
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);
  const jump = parseLineJump(query);
  const said = jump ? fill(t('Enter goes to line {n}'), jump) : !query ? '' : total ? `${at + 1} / ${total}${total >= MAX_MATCHES ? '+' : ''}` : t('No matches');
  return (
    <div className="file-find" role="search">
      <MagnifyingGlass size={14} className="file-find-icon" />
      <input
        ref={input}
        className="file-find-input"
        value={query}
        spellCheck={false}
        placeholder={t('Find in this file, or :line')}
        aria-label={t('Find in this file')}
        onChange={(e) => onQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
            e.preventDefault();
            if (jump) onJump(jump);
            else onStep(e.shiftKey ? -1 : 1);
          } else if (e.key === 'F3') {
            e.preventDefault();
            onStep(e.shiftKey ? -1 : 1);
          }
        }}
      />
      <span className={`file-find-count num${query && !jump && !total ? ' is-none' : ''}`} aria-live="polite">
        {said}
      </span>
      <button type="button" className="icon-btn is-small" aria-label={t('Previous match')} data-tip={t('Previous match')} data-keys="Shift+Enter" disabled={!total} onClick={() => onStep(-1)}>
        <CaretUp size={14} />
      </button>
      <button type="button" className="icon-btn is-small" aria-label={t('Next match')} data-tip={t('Next match')} data-keys="Enter" disabled={!total} onClick={() => onStep(1)}>
        <CaretDown size={14} />
      </button>
      <button type="button" className="icon-btn is-small" aria-label={t('Close')} data-tip={t('Close')} data-keys="Esc" onClick={onClose}>
        <X size={14} />
      </button>
    </div>
  );
}
