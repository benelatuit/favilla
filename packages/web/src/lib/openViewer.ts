import { setUi, type ViewerImage } from './store';

export type ViewerSize = { w: number; h: number };

/** Shared viewer geometry/origin state so callers can open the viewer without bundling Viewer.tsx on first paint. */
export const viewerState = {
  sizes: new Map<string, ViewerSize>(),
  origin: null as { el: HTMLImageElement; index: number } | null,
  opener: null as HTMLElement | null,
  openings: 0,
};

function sameSrc(a: string, b: string): boolean {
  try {
    return new URL(a, location.href).href === new URL(b, location.href).href;
  } catch {
    return a === b;
  }
}

/**
 * Open the viewer on these pictures, at the one numbered `index`. `from` is what was pressed (a thumbnail, or the
 * button holding one): the picture grows out of it and goes back into it on close.
 */
export function openViewer(images: ViewerImage[], index = 0, from?: Element | null): void {
  if (!images.length) return;
  const at = Math.max(0, Math.min(index, images.length - 1));
  const img = from instanceof HTMLImageElement ? from : (from?.querySelector('img') ?? null);
  viewerState.origin = img ? { el: img, index: at } : null;
  const remoteSrc = img?.dataset.remoteSrc;
  if (img && remoteSrc && sameSrc(img.src, images[at].src)) {
    images = images.map((image, i) => (i === at ? { ...image, src: remoteSrc } : image));
  }
  if (img?.naturalWidth && sameSrc(remoteSrc ?? img.src, images[at].src)) {
    viewerState.sizes.set(images[at].src, { w: img.naturalWidth, h: img.naturalHeight });
  }
  viewerState.opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  setUi({ viewer: { images, index: at, opened: ++viewerState.openings } });
}
