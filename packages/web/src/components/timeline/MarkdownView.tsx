import { memo, useEffect, useLayoutEffect, useRef } from 'react';
import { checkRefs, demoteMissing, hasMissing, unknownRefs, whenAtRest } from '../../lib/fileCheck';
import { markMarkdownEdited, renderMarkdown, renderStreamingParts, updateStreamingMarkdown } from '../../lib/markdown';
import { openRef } from '../../lib/openRef';
import { remoteMode } from '../../lib/remote';
import { useSessionScope } from '../tools/SessionScope';
import { openViewer } from '../ui/Viewer';

/**
 * A click on a picture in an answer: one on this computer (`data-local`) opens in the media view, as a link to the file
 * does; any other (a pic: name, the web) in the viewer, full size and zoomable, with the figures beside it in the same
 * row to step through.
 */
export function openMarkdownImage(img: HTMLImageElement): void {
  if (img.dataset.local) {
    openRef(img.dataset.local, { session: img.dataset.session });
    return;
  }
  const row = img.closest('.md-figures');
  const imgs = row ? [...row.querySelectorAll<HTMLImageElement>('img:not([data-local])')] : [img];
  const at = Math.max(0, imgs.indexOf(img));
  openViewer(
    imgs.map((i) => ({ src: i === img ? i.src : i.dataset.remoteSrc || i.src, name: i.alt || 'image' })),
    at,
    img,
  );
}

/**
 * Pictures in markdown: a click opens them (openMarkdownImage), and one that cannot be read becomes a line naming it
 * instead of the browser's broken-image mark.
 */
export function useMarkdownImages(ref: React.RefObject<HTMLElement | null>, missing: string): void {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onClick = (e: MouseEvent) => {
      const img = e.target as HTMLImageElement;
      if (img.tagName !== 'IMG' || !img.closest('.md')) return;
      // A picture a link holds is the link's.
      if (img.closest('a[href]')) return;
      e.preventDefault();
      openMarkdownImage(img);
    };
    const onError = (e: Event) => {
      const img = e.target as HTMLImageElement;
      if (img.tagName !== 'IMG' || !img.closest('.md')) return;
      const span = document.createElement('span');
      span.className = 'md-img-missing';
      const path = new URL(img.src, location.href).searchParams.get('path');
      span.textContent = `${missing}: ${img.alt || path || img.src}`;
      // A figure goes with its picture: its words are in the line that stands in.
      markMarkdownEdited(img);
      (img.closest('.md-figure') ?? img).replaceWith(span);
    };
    el.addEventListener('click', onClick);
    // Load errors do not bubble; they are seen on the way down.
    el.addEventListener('error', onError, true);
    return () => {
      el.removeEventListener('click', onClick);
      el.removeEventListener('error', onError, true);
    };
  }, [ref, missing]);
}

/** Copy buttons in code blocks rendered from markdown. */
export function useCodeCopy(ref: React.RefObject<HTMLElement | null>, done: string): void {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onClick = (e: MouseEvent) => {
      const btn = (e.target as HTMLElement).closest('[data-copy-code]') as HTMLButtonElement | null;
      if (!btn) return;
      const code = btn.closest('pre')?.querySelector('code')?.textContent ?? '';
      navigator.clipboard.writeText(code).then(() => {
        markMarkdownEdited(btn);
        btn.classList.add('is-done');
        btn.dataset.tip = done;
        setTimeout(() => btn.classList.remove('is-done'), 1400);
      });
    };
    el.addEventListener('click', onClick);
    return () => el.removeEventListener('click', onClick);
  }, [ref, done]);
}

/** Answers waiting to come near the view, with what each does then; one watcher for each box they scroll in. */
const nearing = new Map<Element, () => void>();
const watchers = new WeakMap<Element | Document, IntersectionObserver>();

function whenNear(el: Element, act: () => void): () => void {
  if (typeof IntersectionObserver === 'undefined') {
    queueMicrotask(act);
    return () => {};
  }
  // Watched in the box the conversation scrolls in: a margin on the window does not reach past that box's edge.
  const root = el.closest('.scroll') ?? el.ownerDocument;
  const watcher =
    watchers.get(root) ??
    new IntersectionObserver(
      (entries) => {
        for (const e of entries) if (e.isIntersecting) nearing.get(e.target)?.();
      },
      { root, rootMargin: '400px 0px' },
    );
  watchers.set(root, watcher);
  nearing.set(el, act);
  watcher.observe(el);
  return () => {
    nearing.delete(el);
    watcher.unobserve(el);
  };
}

/**
 * A chip for a file found nowhere the file view looks becomes the inline code it was written as. Its files are asked
 * about once the text is written, never while it streams, and no more once each is known: when the page is at rest
 * the answer is watched, and when it comes near the view and the page is at rest again they are asked about
 * (lib/fileCheck.ts). Drawing the answer does nothing for it but this, so it waits for nothing. What is known already
 * is applied before the answer is painted, so an answer drawn again shows no chip it had lost. `html` is the markup
 * the text was drawn with: React sets it again only when it changes, and the chips with it.
 */
function useMissingRefs(ref: React.RefObject<HTMLElement | null>, session: string | undefined, html: string | undefined): void {
  useLayoutEffect(() => {
    const el = ref.current;
    // On a phone each lookup crosses the channel to the computer: its chips stay, and the view says what it found.
    if (!el || !session || html === undefined || remoteMode || !html.includes('file-ref')) return;
    if (hasMissing(session)) demoteMissing(el, session);
    let near: (() => void) | undefined;
    const ask = () => {
      rest = undefined;
      const paths = unknownRefs(el, session);
      if (!paths.length) return stop();
      void checkRefs(session, paths).then(() => {
        if (!el.isConnected) return;
        demoteMissing(el, session);
        // A file whose lookup failed, or past the files asked at once, is asked about when the answer comes near again.
        if (!unknownRefs(el, session).length) stop();
      });
    };
    let rest: (() => void) | undefined = whenAtRest(() => {
      rest = undefined;
      if (el.isConnected && unknownRefs(el, session).length) near = whenNear(el, () => void (rest ??= whenAtRest(ask)));
    });
    const stop = () => {
      near?.();
      near = undefined;
      rest?.();
      rest = undefined;
    };
    return stop;
  }, [ref, session, html]);
}

/** `stamp`: the message the text is in, so its pictures are loaded for it and not taken from an earlier answer's (see pictureSrc). */
export const Markdown = memo(function Markdown({ text, streaming, className, stamp }: { text: string; streaming?: boolean; className?: string; stamp?: string }) {
  const { sessionId: session } = useSessionScope();
  const ref = useRef<HTMLDivElement>(null);
  const mounted = useRef<ReturnType<typeof updateStreamingMarkdown>>(undefined);
  const parts = streaming ? renderStreamingParts(text, session, stamp) : undefined;
  useLayoutEffect(() => {
    mounted.current = parts && updateStreamingMarkdown(ref.current!, parts, mounted.current);
  }, [parts]);
  const html = parts ? undefined : renderMarkdown(text, session, stamp);
  useMissingRefs(ref, session, html);
  return <div ref={ref} className={`md${streaming ? ' is-streaming' : ''}${className ? ` ${className}` : ''}`} dangerouslySetInnerHTML={html === undefined ? undefined : { __html: html }} />;
});
