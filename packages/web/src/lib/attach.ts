import { fileToImage } from './api';
import { desktop } from './desktop';
import { toast } from './store';

/** A picture that goes with a message, as the composer holds it and the send and fork requests take it. */
export type Picture = { mediaType: string; data: string; name: string };

/** A picture this size or over is left out of a message. */
const PICTURE_MAX = 5 * 1024 * 1024;

/**
 * Files given to a message by a drop, a paste or the attach button, taken the same way by the composer and by the
 * editor of a sent message: the pictures read to go with it, those of 5 MB or more left out with a word; other files
 * by their paths, to be named in its words with @, where the desktop app gives the paths. A browser does not, so
 * there a word says to name them with @.
 */
export async function takeFiles(files: File[], t: (key: string) => string): Promise<{ pictures: Picture[]; paths: string[] }> {
  const images = files.filter((f) => f.type.startsWith('image/'));
  const others = files.filter((f) => !f.type.startsWith('image/'));
  const fit = images.filter((f) => f.size < PICTURE_MAX);
  if (fit.length < images.length) toast(t('Images over 5 MB are left out.'), 'warn');
  const pictures = await Promise.all(fit.map(fileToImage));
  const paths = others.map((f) => desktop?.pathForFile(f) || (f as File & { path?: string }).path).filter(Boolean) as string[];
  if (!paths.length && others.length && !desktop) toast(t('Mention files with @ to attach them.'), 'info');
  return { pictures, paths };
}

/** Words with files named after them, each with @ and in quotes where its path has a space. */
export function withPaths(text: string, paths: string[]): string {
  if (!paths.length) return text;
  return `${text}${text && !text.endsWith(' ') ? ' ' : ''}${paths.map((p) => `@${/\s/.test(p) ? `"${p}"` : p}`).join(' ')} `;
}
