import { count, fill, useT } from '../lib/i18n';
import { lineCount } from '../lib/paste';
import { ClipboardText, Crosshair, FileText, ImageIcon, X } from './icons';

/**
 * What goes with a message, as the composer shows it before it is sent and the editor of a sent message shows it
 * again: pictures, long pastes and elements pointed at, in one row of one height, each with its remove mark, and an
 * opened paste to read. One set of pieces, so the two say and look the same.
 */

/** What a paste's view draws at most: the start of a very long one is enough to know it by. */
export const PASTE_SHOWN = 20_000;

function Remove({ className, onRemove }: { className: string; onRemove: () => void }) {
  const t = useT();
  return (
    <button type="button" className={className} aria-label={t('Remove')} onClick={onRemove}>
      <X size={10} weight="bold" />
    </button>
  );
}

export function Thumb({ src, name, onRemove, onError }: { src: string; name: string; onRemove: () => void; onError?: () => void }) {
  return (
    <figure className="thumb">
      <img src={src} alt={name} onError={onError} />
      <Remove className="thumb-remove" onRemove={onRemove} />
    </figure>
  );
}

/** A picture a sent message carried that the page cannot show: where it stood, by its name. */
export function PictureGone({ name, onRemove }: { name: string; onRemove: () => void }) {
  const t = useT();
  return (
    <span className="pointed-chip is-gone">
      <ImageIcon size={16} />
      <span className="chip-lines">
        <bdi className="chip-name">{name}</bdi>
        <span className="chip-meta">{t('Picture not found')}</span>
      </span>
      <Remove className="pointed-remove" onRemove={onRemove} />
    </span>
  );
}

/** A long paste, numbered in the order it goes; without `onRemove` it stays as it was sent. */
export function PasteChip({ n, text, open, onToggle, onRemove }: { n: number; text: string; open: boolean; onToggle: () => void; onRemove?: () => void }) {
  const t = useT();
  return (
    <span className={`pointed-chip is-paste${open ? ' is-open' : ''}${onRemove ? '' : ' is-kept'}`}>
      <button type="button" className="paste-open" aria-expanded={open} data-tip={open ? undefined : t('Show the pasted text')} onClick={onToggle}>
        <ClipboardText size={16} />
        <span className="chip-lines">
          <span className="chip-name">{fill(t('Pasted text {n}'), n)}</span>
          <span className="chip-meta num">{count(t, lineCount(text), '{n} line', '{n} lines')}</span>
        </span>
      </button>
      {onRemove && <Remove className="pointed-remove" onRemove={onRemove} />}
    </span>
  );
}

/** An element pointed at in the preview: the start of its words, and its tag under them; or its tag alone. */
export function PointChip({ name, meta, selector, onRemove }: { name: string; meta?: string; selector: string; onRemove?: () => void }) {
  return (
    <span className={`pointed-chip${onRemove ? '' : ' is-kept'}`} data-tip={selector}>
      <Crosshair size={16} />
      <span className="chip-lines">
        <bdi className="chip-name">{name}</bdi>
        {meta && <span className="chip-meta mono">{meta}</span>}
      </span>
      {onRemove && <Remove className="pointed-remove" onRemove={onRemove} />}
    </span>
  );
}

/** A file the terminal attached for an @ name: it goes again as it went. */
export function FileChip({ path }: { path: string }) {
  return (
    <span className="pointed-chip is-kept" data-tip={path}>
      <FileText size={16} />
      <span className="chip-lines">
        <bdi className="chip-name mono">{path}</bdi>
      </span>
    </span>
  );
}

/** The opened paste, and the way to edit it: back into the message box as plain text. */
export function PasteView({ text, onIntoText }: { text: string; onIntoText?: () => void }) {
  const t = useT();
  return (
    <div className="paste-view">
      <pre tabIndex={0}>{text.length > PASTE_SHOWN ? `${text.slice(0, PASTE_SHOWN)}\n…` : text}</pre>
      <div className="paste-view-bar">
        <span className="paste-view-note">{t('Sent with your message, after your words.')}</span>
        {onIntoText && (
          <button type="button" className="paste-view-act" onClick={onIntoText}>
            {t('Put it in the message box')}
          </button>
        )}
      </div>
    </div>
  );
}
