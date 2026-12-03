import { unb64 } from '@favilla/core/remote/e2e';
import { PHONE_LIMIT, type MediaKind } from '@favilla/core/util/file-kinds';
import { api, ApiError } from './api';
import { remote, remoteMode } from './remote';

/** What the server says of a file the media view shows, and nothing of what is in it. */
export interface MediaStat {
  path: string;
  relative: string;
  kind: MediaKind | 'folder' | 'other';
  /** The type it is sent as; '' for a file the page does not show. */
  type: string;
  size: number;
  modified: number;
  /** The system would not run it, so the desktop app may hand it to the program the system has for it. */
  opens: boolean;
  /** Other files of the project whose paths end the same way, when the answer gave only the end. */
  others: number;
  /** Whether an earlier snapshot of this picture exists in the session's checkpoints. */
  hasBefore?: boolean;
}

const query = (path: string, session?: string) => `path=${encodeURIComponent(path)}${session ? `&session=${encodeURIComponent(session)}` : ''}`;

/** Where the page loads a file it shows, as an element's source: the server sends it in the ranges asked for. */
export const mediaSrc = (path: string, session?: string, before = false) => `/api/media?${before ? 'before&' : ''}${query(path, session)}`;

export const mediaStat = (path: string, session?: string) => api<MediaStat>(`/media?stat&${query(path, session)}`);

/**
 * The most a window reads whole to show a file (a PDF is read whole before its first page is drawn): on a phone what
 * the server sends it, on the computer a size whose pages still draw in a moment.
 */
export const WHOLE_LIMIT = remoteMode ? PHONE_LIMIT : 64 * 1024 * 1024;

/** A file's bytes, through the phone's channel on a phone. */
export async function mediaBytes(path: string, session?: string, signal?: AbortSignal, before = false): Promise<Uint8Array<ArrayBuffer>> {
  if (remoteMode) {
    const r = await remote.request('GET', `/media?${before ? 'before&' : ''}${query(path, session)}`);
    signal?.throwIfAborted();
    if (r.s >= 400 || r.b64 === undefined) throw new ApiError(r.s, (r.b as { error?: string } | undefined)?.error ?? String(r.s));
    return unb64(r.b64);
  }
  const res = await fetch(mediaSrc(path, session, before), { credentials: 'same-origin', signal });
  if (!res.ok) throw new ApiError(res.status, ((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? `${res.status} ${res.statusText}`);
  return new Uint8Array(await res.arrayBuffer());
}
