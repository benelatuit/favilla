import { useEffect } from 'react';
import { openDoc } from './docs';
import { refKind } from './fileRefs';
import { openMedia } from '../components/media-open';

/**
 * Open a file an answer named, as a chip or a link, by what it is: text in the file view at its lines, or media/PDF/binary
 * in the media view. Opens the doc tab synchronously for instant feedback and warms `FileView` on demand so first paint
 * never bundles the code/diff viewer stack.
 */
export function openRef(path: string, at: { line?: number; end?: number; session?: string } = {}): void {
  const kind = refKind(path);
  if (kind === 'text' || kind === 'other') {
    openDoc({ kind: 'file', path, ...at });
    void import('../components/FileView').then((m) => m.warmFile(path, at));
    return;
  }
  openMedia(path, at.session);
}

/** Any file reference in any rendered answer opens the view, by click or by Enter and Space when focused. */
export function useFileRefClicks(): void {
  useEffect(() => {
    const open = (el: HTMLElement) =>
      openRef(el.dataset.file!, {
        line: Number(el.dataset.line) || undefined,
        end: Number(el.dataset.end) || undefined,
        session: el.dataset.session,
      });
    const onClick = (e: MouseEvent) => {
      const link = (e.target as Element | null)?.closest?.('a[data-local]') as HTMLAnchorElement | null;
      if (link?.dataset.local) {
        e.preventDefault();
        openRef(link.dataset.local, { session: link.dataset.session });
        return;
      }
      const el = (e.target as Element | null)?.closest?.('.file-ref') as HTMLElement | null;
      if (!el?.dataset.file) return;
      e.preventDefault();
      open(el);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const el = (e.target as Element | null)?.closest?.('.file-ref') as HTMLElement | null;
      if (!el?.dataset.file) return;
      e.preventDefault();
      open(el);
    };
    document.addEventListener('click', onClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('click', onClick);
      document.removeEventListener('keydown', onKey);
    };
  }, []);
}
