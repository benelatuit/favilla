import { useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { closeDoc, openDoc } from '../lib/docs';
import { fileName, refKind } from '../lib/fileRefs';
import { useT } from '../lib/i18n';
import { mediaSrc, mediaStat, type MediaStat } from '../lib/media';
import { remoteMode } from '../lib/remote';
import type { MediaDoc } from '../lib/store';
import { ArrowCounterClockwise, FileAudio, FileBlank, FileImage, FileText, FileVideo, FolderSimple, type Icon } from './icons';
import { DocBar, DocTitle } from './file/DocBar';
import { Pen } from './Pen';

/**
 * Opening a file an answer named that is no text, apart from its view (MediaView), whose code is fetched once the
 * window is idle (App.tsx) or as the first such file is opened: the view, its players and the PDF reader it starts
 * are no weight on the page's start.
 */

export type MediaKind = MediaStat['kind'];

export const MEDIA_ICONS: Record<MediaKind, Icon> = { image: FileImage, video: FileVideo, audio: FileAudio, pdf: FileText, folder: FolderSimple, other: FileBlank };

/** The kind a document is by its name, until the server has said. */
export function kindByName(path: string): MediaKind {
  const k = refKind(path);
  return k === 'image' || k === 'video' || k === 'audio' || k === 'pdf' ? k : 'other';
}

/** The media view's icon for a document, by its name: the tab's and the header's. */
export const mediaIcon = (path: string): Icon => MEDIA_ICONS[kindByName(path)];

type ViewCode = typeof import('./MediaView');

/**
 * The view's code, fetched once. Waited for by hand, not with React.lazy: React holds a Suspense boundary's content
 * back for 300 ms after showing its fallback, and a picture opened before the code was in took that much longer.
 */
let viewCode: ViewCode | null = null;
let viewFailed = false;
let viewLoad: Promise<ViewCode> | null = null;
const viewWatchers = new Set<() => void>();
const tellWatchers = () => {
  for (const watcher of viewWatchers) watcher();
};

export function loadMediaView(): Promise<ViewCode> {
  if (viewLoad) return viewLoad;
  viewLoad = import('./MediaView').then(
    (code) => {
      viewCode = code;
      tellWatchers();
      return code;
    },
    (e: unknown) => {
      // Asked for again by the next file opened, or by Try again.
      viewLoad = null;
      viewFailed = true;
      tellWatchers();
      throw e;
    },
  );
  if (viewFailed) {
    viewFailed = false;
    tellWatchers();
  }
  return viewLoad;
}

const watchView = (watcher: () => void) => {
  viewWatchers.add(watcher);
  if (!viewCode) loadMediaView().catch(() => {});
  return () => void viewWatchers.delete(watcher);
};
const viewNow = (): ViewCode | 'failed' | null => viewCode ?? (viewFailed ? 'failed' : null);

/**
 * Stats asked for as a file is opened, so the server answers while the panel is drawn for it; the view takes the
 * answer once it is drawn (as FileView takes a file's text).
 */
const ahead = new Map<string, { read: Promise<MediaStat>; at: number; picture?: HTMLImageElement }>();
const FRESH = 2000;
const aheadKey = (path: string, session?: string) => `${session ?? ''}\n${path}`;

export function takeStat(path: string, session?: string): Promise<MediaStat> {
  const key = aheadKey(path, session);
  const early = ahead.get(key);
  ahead.delete(key);
  return early && performance.now() - early.at < FRESH ? early.read : mediaStat(path, session);
}

/** Open a file an answer named that is no text: in the side panel, or over the page on a phone. Nothing is started. */
export function openMedia(path: string, session?: string): void {
  // The view's code comes with the file's facts, when the window was not idle long enough to fetch it before.
  if (!viewCode) loadMediaView().catch(() => {});
  const now = performance.now();
  for (const [key, early] of ahead) if (now - early.at >= FRESH) ahead.delete(key);
  const read = mediaStat(path, session);
  // The view takes the answer and says what went wrong; one left untaken goes quietly.
  read.catch(() => {});
  // A picture is asked for with its facts, on the computer, instead of once they are in: the page keeps the picture
  // it loaded for the view's own element, which asks for it by the same address (ImageStage).
  let picture: HTMLImageElement | undefined;
  if (!remoteMode && kindByName(path) === 'image' && typeof Image !== 'undefined') {
    picture = new Image();
    picture.src = mediaSrc(path, session);
  }
  ahead.set(aheadKey(path, session), { read, at: now, picture });
  openDoc({ kind: 'media', path, ...(session ? { session } : {}) });
}

/** The pen that writes while a file is fetched, said as such to a screen reader. */
export function MediaWait({ className = 'media-wait' }: { className?: string }) {
  const t = useT();
  return (
    <span className={className} role="status" aria-label={t('Loading…')}>
      <Pen width={24} />
    </span>
  );
}

/** The view's stage while its code is fetched, or what the view says of a read that failed when it did not come. */
function CodeStage({ failed }: { failed: boolean }) {
  const t = useT();
  if (!failed)
    return (
      <div className="media-stage is-wait">
        <MediaWait />
      </div>
    );
  return (
    <div className="media-stage is-state">
      <div className="media-state" role="status" data-problem="failed">
        <h2 className="media-state-title">{t('Could not read the file')}</h2>
        <p className="media-state-body">{t('Something went wrong while reading it.')}</p>
        <div className="media-actions">
          <button type="button" className="btn is-small" onClick={() => void loadMediaView().catch(() => {})}>
            <ArrowCounterClockwise size={16} />
            {t('Try again')}
          </button>
        </div>
      </div>
    </div>
  );
}

/** A file an answer named that is no text, in the panel or over the page (MediaView); its header and the pen until the view's code is in. */
export function MediaPanel({ doc, inline = false }: { doc: MediaDoc; inline?: boolean }) {
  const code = useSyncExternalStore(watchView, viewNow, viewNow);
  if (code && code !== 'failed') return <code.MediaView doc={doc} inline={inline} />;
  const name = fileName(doc.path);
  const HeadIcon = mediaIcon(doc.path);
  const close = () => closeDoc(doc.id);
  const sheet = (
    <div className={`file-view media-view${inline ? ' is-inline' : ''}`} role={inline ? 'region' : 'dialog'} aria-modal={inline ? undefined : true} aria-label={name}>
      {!inline && <DocTitle icon={HeadIcon} name={name} onClose={close} />}
      <DocBar />
      <CodeStage failed={code === 'failed'} />
    </div>
  );
  if (inline) return sheet;
  return createPortal(
    <div className="scrim is-sheet file-view-scrim" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      {sheet}
    </div>,
    document.body,
  );
}

/** What FileView shows for a file it cannot show as text (MediaView's FileFacts); the pen until the view's code is in. */
export function MediaFacts({ path, session }: { path: string; session?: string }) {
  const code = useSyncExternalStore(watchView, viewNow, viewNow);
  if (code && code !== 'failed') return <code.FileFacts path={path} session={session} />;
  return <CodeStage failed={code === 'failed'} />;
}
