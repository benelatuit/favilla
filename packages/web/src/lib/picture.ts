import { desktop } from './desktop';
import { toast } from './store';
import type { ToolDisplay } from './types';

type T = (key: string) => string;

/**
 * A session's own pictures, copied and saved from where the page loads them: the server's blob store (GET /api/blob),
 * which keeps every picture of a session once. Nothing is written to disk on the way: the clipboard takes the picture
 * from the page, and a saved one goes only where the person picks.
 */

/** A picture a row shows that has no file on disk to open or show: what a right click on the row offers instead. */
export interface MenuPicture {
  src: string;
  /** The name it is saved under. */
  name: string;
  /** Open it in the page's viewer. */
  open(): void;
}

const menuPictures = new WeakMap<Element, MenuPicture>();

/** For a ref: the element a right click lands on (marked data-ctx="picture") and its picture. */
export function keepPicture(el: Element | null, picture: MenuPicture): (() => void) | undefined {
  if (!el) return;
  menuPictures.set(el, picture);
  return () => void menuPictures.delete(el);
}

export const pictureAt = (el: Element): MenuPicture | undefined => menuPictures.get(el);

/** The path that stands for a picture of the session, `.favilla/images/img-NN.<ext>` (core: context/images.ts). */
const STAND_IN = /^(?:\.[\\/])?\.favilla[\\/]+images[\\/]+img-\d+\.[a-z0-9]+$/i;

/**
 * Whether a read shows a picture of the session by the path that stands for it, which is no file on disk. The page is
 * not told where a read took its picture from, so a real file of that name in the project, which the read tool takes
 * only when the session has no picture by that number, counts as one too: its menu then offers the picture it showed.
 */
export function isStandIn(d: ToolDisplay | undefined): boolean {
  return d?.kind === 'file' && !!d.image && STAND_IN.test(d.path);
}

/** The name a picture is saved under: its own, with an ending (a region of one, opened by the model, is a PNG). */
export const savedName = (name: string): string => (/\.[a-z0-9]{2,5}$/i.test(name) ? name : `${name}.png`);

function fetchPicture(src: string): Promise<Blob> {
  return fetch(src).then((r) => (r.ok ? r.blob() : Promise.reject(new Error(`HTTP ${r.status}`))));
}

/** The clipboard takes PNG from a page in every browser: any other kind is drawn once into one. */
async function asPng(blob: Blob): Promise<Blob> {
  if (blob.type === 'image/png') return blob;
  const bitmap = await createImageBitmap(blob);
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  canvas.getContext('2d')!.drawImage(bitmap, 0, 0);
  bitmap.close();
  return canvas.convertToBlob({ type: 'image/png' });
}

/**
 * Copy a picture and say so. The clipboard is asked at once, in the click, with the picture to follow: a browser lets
 * a page write to it only while the click is fresh.
 */
export function copyPicture(src: string, t: T): Promise<boolean> {
  let wrote: Promise<void>;
  try {
    wrote = navigator.clipboard.write([new ClipboardItem({ 'image/png': fetchPicture(src).then(asPng) })]);
  } catch {
    wrote = Promise.reject(new Error('No clipboard'));
  }
  return wrote.then(
    () => {
      toast(t('Copied'), 'info');
      return true;
    },
    () => {
      toast(t('Could not use the clipboard'), 'error');
      return false;
    },
  );
}

interface SaveHandle {
  createWritable(): Promise<{ write(data: Blob): Promise<void>; close(): Promise<void> }>;
}
type SavePicker = (options: { suggestedName?: string }) => Promise<SaveHandle>;

/**
 * Save a picture where the person picks, under the name it came with. In the desktop app the app's own save dialog;
 * in a browser its save dialog where it has one, and its downloads where it has not. Resolves to whether it was saved.
 */
export async function savePicture(src: string, name: string, t: T): Promise<boolean> {
  if (desktop?.savePicture) {
    try {
      const bytes = new Uint8Array(await (await fetchPicture(src)).arrayBuffer());
      const r = await desktop.savePicture(name, bytes);
      if (r.error) toast(t(r.error), 'error');
      else if (r.saved) toast(t('Saved'), 'info');
      return r.saved;
    } catch {
      toast(t('Could not save'), 'error');
      return false;
    }
  }
  const picker = (window as { showSaveFilePicker?: SavePicker }).showSaveFilePicker;
  let handle: SaveHandle | undefined;
  if (picker) {
    try {
      handle = await picker({ suggestedName: name });
    } catch (e) {
      // Closed without a place picked. Refused for another reason (the click no longer fresh): the downloads instead.
      if ((e as { name?: string }).name === 'AbortError') return false;
    }
  }
  if (handle) {
    try {
      const out = await handle.createWritable();
      await out.write(await fetchPicture(src));
      await out.close();
      toast(t('Saved'), 'info');
      return true;
    } catch {
      toast(t('Could not save'), 'error');
      return false;
    }
  }
  const link = document.createElement('a');
  link.href = src;
  link.download = name;
  link.click();
  return true;
}
