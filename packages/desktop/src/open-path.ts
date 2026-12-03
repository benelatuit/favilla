import fs from 'node:fs';
import path from 'node:path';
import { refusedPath, runsWhenOpened } from '@favilla/core/util/file-kinds';
import { isWindows, linkLeadsAway } from '@favilla/core/util/paths';

/**
 * What the desktop app may hand to the program the system has for a file, asked by the page: an absolute path on
 * this computer (no share, device or stream, and no link on the way that leads to one), to a file that is there and
 * that the system would not run, by its own name or by the name of the file a link leads to. The page offers the
 * button only where this holds; this is the check that counts, since a page can be made to ask anything.
 */
export async function openable(file: unknown): Promise<{ path: string } | { refused: string }> {
  if (typeof file !== 'string' || !path.isAbsolute(file)) return { refused: 'Not an absolute path' };
  if (refusedPath(file, isWindows) || (await linkLeadsAway(file))) return { refused: 'Not a path the app opens' };
  if (runsWhenOpened(file)) return { refused: 'A file that runs is not opened' };
  const real = await fs.promises.realpath(file).catch(() => '');
  if (!real) return { refused: 'No such file' };
  if (runsWhenOpened(real)) return { refused: 'A file that runs is not opened' };
  return { path: real };
}

/**
 * What the desktop app may show selected in its folder: an absolute path on this computer, as for opening, to a file
 * or folder that is there. A file that is gone is said to be gone: the system would show nothing, or its own message.
 */
export async function showable(file: unknown): Promise<{ path: string } | { refused: string }> {
  if (typeof file !== 'string' || !path.isAbsolute(file)) return { refused: 'Not an absolute path' };
  if (refusedPath(file, isWindows) || (await linkLeadsAway(file))) return { refused: 'Not a path the app opens' };
  if (!(await fs.promises.lstat(file).then(() => true, () => false))) return { refused: 'No such file' };
  return { path: file };
}

/** What the page is told when the program the system has for a file did not open it: a few words it translates. */
export const openFailed = (error: string): string => (error ? 'Could not open' : '');

/** The pictures the app saves, by what their bytes begin with: the ending a saved one gets, and its kind for the dialog. */
const PICTURES: [ext: string, kind: string, is: (b: Uint8Array) => boolean][] = [
  ['png', 'PNG', (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47],
  ['jpg', 'JPEG', (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff],
  ['gif', 'GIF', (b) => b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38],
  ['webp', 'WebP', (b) => b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50],
];
/** The most a picture handed over to be saved may hold: a session keeps none larger. */
const PICTURE_MOST = 64 * 1024 * 1024;

/**
 * A picture the page hands over to be saved where the person picks (a session's pictures are kept in its blob store,
 * and the page has them from there): bytes that are a picture, and the name the page suggests, as a name alone with
 * the picture's own ending, so the dialog never starts on a folder or on a file that would run.
 */
export function pictureToSave(name: unknown, bytes: unknown): { name: string; ext: string; kind: string; bytes: Uint8Array } | { refused: string } {
  if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > PICTURE_MOST) return { refused: 'Not a picture' };
  const type = PICTURES.find(([, , is]) => is(bytes));
  if (!type) return { refused: 'Not a picture' };
  const [ext, kind] = type;
  const given = typeof name === 'string' ? (name.split(/[\\/]/).pop() ?? '') : '';
  const base = given
    .replace(/\.[^.]*$/, '')
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '-')
    .replace(/^[\s.-]+|[\s.]+$/g, '')
    .slice(0, 80);
  return { name: `${base || 'picture'}.${ext}`, ext, kind, bytes };
}

/**
 * Where the desktop app may write a picture, at the place the person picked in the save dialog: an absolute path on
 * this computer, no share, device or stream, and never a file the system would run, whatever name was typed.
 */
export function savable(file: unknown): { path: string } | { refused: string } {
  if (typeof file !== 'string' || !path.isAbsolute(file)) return { refused: 'Not an absolute path' };
  if (refusedPath(file, isWindows)) return { refused: 'Not a place the app saves to' };
  if (runsWhenOpened(file)) return { refused: 'A file that runs is not saved' };
  return { path: file };
}
