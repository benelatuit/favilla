import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { PDFDocumentProxy, RenderTask } from 'unpdf/pdfjs';
import { extensionOf, PHONE_LIMIT } from '@favilla/core/util/file-kinds';
import { ApiError } from '../lib/api';
import { copyText } from '../lib/clipboard';
import { desktop, showInFolder } from '../lib/desktop';
import { closeDoc, keyForDoc, takesKeys } from '../lib/docs';
import { notFoundOf, type NotFound } from '../lib/fileCheck';
import { fileName, shownFolder } from '../lib/fileRefs';
import { clock, fmtBytes } from '../lib/format';
import { fill, resolveLang, useT } from '../lib/i18n';
import { mediaBytes, mediaSrc, mediaStat, WHOLE_LIMIT, type MediaStat } from '../lib/media';
import { openPdf, pdfError } from '../lib/pdf';
import { remoteMode } from '../lib/remote';
import { toast, useStore, type MediaDoc } from '../lib/store';
import { DocBar, DocTitle } from './file/DocBar';
import { FileMark, FileMissing } from './FileMissing';
import { SplitHandle } from './HtmlSandboxPreview';
import { ArrowCounterClockwise, ArrowSquareOut, Copy, CornersIn, CornersOut, FolderOpen, MagnifyingGlassMinus, MagnifyingGlassPlus, Pause, Play, SpeakerHigh, SpeakerX } from './icons';
import { kindByName, MEDIA_ICONS, MediaWait, takeStat } from './media-open';

type T = (key: string) => string;

/** What stands between a file and its view, as the view says it; for a file not found, where the server looked. */
type Problem = { kind: 'missing' | 'outside' | 'big' | 'unsupported' | 'locked' | 'failed'; detail?: string; found?: NotFound | null };

function problemOf(e: unknown): Problem {
  const status = e instanceof ApiError ? e.status : 0;
  if (status === 404) return { kind: 'missing', found: notFoundOf(e) };
  if (status === 403) return { kind: 'outside' };
  if (status === 413) return { kind: 'big' };
  if (status === 415) return { kind: 'unsupported' };
  return { kind: 'failed', detail: (e as Error | null)?.message ?? String(e) };
}

/** A size as people read it, to the byte under a kilobyte. */
const sizeText = (n: number) => (n < 1024 ? `${n} B` : fmtBytes(n));

/** What a file is, as a file manager says it: PNG picture, MP4 video, a folder; ZIP for a kind the app has no word for. */
function typeText(stat: MediaStat, t: T): string {
  if (stat.kind === 'folder') return t('Folder');
  if (stat.kind === 'pdf') return t('PDF document');
  const ext = extensionOf(stat.path).toUpperCase();
  if (!ext) return t('File');
  return stat.kind === 'other' ? ext : fill(t(stat.kind === 'image' ? '{n} picture' : stat.kind === 'video' ? '{n} video' : '{n} audio'), ext);
}

const useLang = () => useStore((s) => resolveLang(s.info?.config.language));

/**
 * What can be done with a file from here: open it with the program the system has for it (on the computer, and never
 * a file the system would run), show it in its folder (on the computer), copy its path. As icons in the header, with
 * their words in a description of the file.
 */
function FileActions({ stat, labelled = false }: { stat: MediaStat; labelled?: boolean }) {
  const t = useT();
  const items: { key: string; label: string; icon: ReactNode; run: () => void }[] = [];
  if (desktop && stat.opens && stat.kind !== 'folder') {
    items.push({ key: 'open', label: t('Open with the default app'), icon: <ArrowSquareOut size={16} />, run: () => void desktop!.openPath(stat.path).then((err) => err && toast(t(err), 'error')) });
  }
  if (desktop) items.push({ key: 'show', label: t('Show in folder'), icon: <FolderOpen size={16} />, run: () => void showInFolder(stat.path).then((err) => err && toast(t(err), 'error')) });
  items.push({ key: 'copy', label: t('Copy path'), icon: <Copy size={16} />, run: () => void copyText(stat.path, t) });
  if (labelled) {
    return (
      <div className="media-actions">
        {items.map((a) => (
          <button key={a.key} type="button" className="btn is-small" data-action={a.key} onClick={a.run}>
            {a.icon}
            {a.label}
          </button>
        ))}
      </div>
    );
  }
  return (
    <>
      {items.map((a) => (
        <button key={a.key} type="button" className="icon-btn is-small" aria-label={a.label} data-tip={a.label} data-action={a.key} onClick={a.run}>
          {a.icon}
        </button>
      ))}
    </>
  );
}

/** The strip under a picture, a player or a PDF: what the file is, and the view's own controls. */
function Foot({ facts, children }: { facts: (string | false | null | undefined)[]; children?: ReactNode }) {
  return (
    <footer className="media-foot">
      <span className="media-foot-facts num">{facts.filter(Boolean).join(' · ')}</span>
      {children && <span className="media-foot-tools">{children}</span>}
    </footer>
  );
}

/** A file the page neither shows nor plays, described: what it is, how large, when it was changed, where it is. */
function Facts({ stat, note }: { stat: MediaStat; note?: string }) {
  const t = useT();
  const lang = useLang();
  const modified = new Intl.DateTimeFormat(lang, { dateStyle: 'medium', timeStyle: 'short' }).format(stat.modified);
  const folder = stat.path.replace(/[\\/]+$/, '').replace(/[\\/][^\\/]*$/, '') || stat.path;
  return (
    <div className="media-stage is-facts">
      <div className="media-about">
        <FileMark kind={stat.kind} ext={extensionOf(stat.path)} />
        <h2 className="media-about-name mono">{fileName(stat.path)}</h2>
        <dl className="media-about-list">
          <dt>{t('Type')}</dt>
          <dd>{typeText(stat, t)}</dd>
          {stat.kind !== 'folder' && (
            <>
              <dt>{t('Size')}</dt>
              <dd className="num" data-tip={stat.size >= 1024 ? fill(t('{n} bytes'), stat.size.toLocaleString(lang)) : undefined}>
                {sizeText(stat.size)}
              </dd>
            </>
          )}
          <dt>{t('Modified')}</dt>
          <dd className="num">{modified}</dd>
          <dt>{t('Where')}</dt>
          <dd className="mono media-about-where">{folder}</dd>
        </dl>
        <FileActions stat={stat} labelled />
        {note && <p className="media-about-note">{note}</p>}
      </div>
    </div>
  );
}

/** Why a described file is not shown or opened from here, when it is not for want of a view of its kind. */
function factsNote(stat: MediaStat, t: T): string | undefined {
  if (desktop && !stat.opens && stat.kind !== 'folder') return t('The system would run this file, so it is not opened from here.');
  return undefined;
}

/**
 * Why a file is not shown, in a few words and a sentence, with what can still be done with it. A file not found says
 * where it was looked for instead (FileMissing), as the file view says it.
 */
function ProblemView({ problem, path, stat, onRetry }: { problem: Problem; path: string; stat: MediaStat | null; onRetry: () => void }) {
  const t = useT();
  if (problem.kind === 'missing') return <FileMissing path={path} found={problem.found ?? null} />;
  const limit = fmtBytes(remoteMode ? PHONE_LIMIT : WHOLE_LIMIT);
  const [title, body] =
    problem.kind === 'outside'
      ? [t('Outside the allowed folders'), t("The app reads files in the session's folder, its scratch folder and paths the session named. This file is none of these.")]
      : problem.kind === 'big'
        ? [t('File too large'), fill(t(remoteMode ? 'Files over {n} are not sent to the phone.' : 'Files over {n} are not shown here.'), limit)]
        : problem.kind === 'unsupported'
          ? [t('Format not supported'), t('This file cannot be shown or played here.')]
          : problem.kind === 'locked'
            ? [t('Protected by a password'), t('This PDF needs a password to open.')]
            : [t('Could not read the file'), t('Something went wrong while reading it.')];
  return (
    <div className="media-stage is-state">
      <div className="media-state" role="status" data-problem={problem.kind}>
        <h2 className="media-state-title">{title}</h2>
        <p className="media-state-body">{body}</p>
        {problem.detail && <p className="media-state-detail mono">{problem.detail}</p>}
        {problem.kind === 'failed' && (
          <div className="media-actions">
            <button type="button" className="btn is-small" onClick={onRetry}>
              <ArrowCounterClockwise size={16} />
              {t('Try again')}
            </button>
          </div>
        )}
        {stat && problem.kind !== 'failed' && <FileActions stat={stat} labelled />}
      </div>
    </div>
  );
}

/** Room around a picture or a PDF's pages on the table. */
const PAD = 16;

/**
 * A picture, fitted to the panel and never enlarged; one larger than the panel is seen at its own size with a click
 * (or the button under it), at the place clicked, and scrolled. Transparent parts show on a checkerboard. It is asked
 * for by the path the answer wrote, the address openMedia asked for it by as the view opened, and shown as it comes:
 * what kind of picture and how large fill in under it when the file's facts do.
 */
function ImageStage({ path, stat, session, onProblem }: { path: string; stat: MediaStat | null; session?: string; onProblem: (p: Problem) => void }) {
  const t = useT();
  const stage = useRef<HTMLDivElement>(null);
  const [natural, setNatural] = useState<[number, number] | null>(null);
  const [box, setBox] = useState<[number, number]>([0, 0]);
  const [fit, setFit] = useState(true);
  const [compare, setCompare] = useState(false);
  const [split, setSplit] = useState(50);
  const [beforeUrl, setBeforeUrl] = useState<string | null>(null);
  const anchor = useRef<{ fx: number; fy: number; px: number; py: number } | null>(null);

  useEffect(() => {
    setCompare(false);
    setBeforeUrl(null);
  }, [path, session]);

  useEffect(() => {
    if (!compare || !stat?.hasBefore) return;
    if (!remoteMode) {
      setBeforeUrl(mediaSrc(path, session, true));
      return;
    }
    const ac = new AbortController();
    let objUrl: string | null = null;
    mediaBytes(path, session, ac.signal, true)
      .then((bytes) => {
        objUrl = URL.createObjectURL(new Blob([bytes], { type: stat.type || 'image/png' }));
        setBeforeUrl(objUrl);
      })
      .catch(() => setCompare(false));
    return () => {
      ac.abort();
      if (objUrl) URL.revokeObjectURL(objUrl);
    };
  }, [compare, path, session, stat?.hasBefore, stat?.type]);

  useLayoutEffect(() => {
    const el = stage.current;
    if (!el) return;
    const measure = () => setBox([el.clientWidth - PAD * 2, el.clientHeight - PAD * 2]);
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    return () => watch.disconnect();
  }, []);

  const scale = natural && box[0] > 0 && box[1] > 0 ? Math.min(1, box[0] / natural[0], box[1] / natural[1]) : 1;
  const zoomable = !!natural && scale < 1;

  // Seen at its own size, the point clicked stays under the pointer (or the middle in the middle).
  useLayoutEffect(() => {
    const a = anchor.current;
    const el = stage.current;
    if (fit || !a || !el || !natural) return;
    anchor.current = null;
    el.scrollLeft = PAD + a.fx * natural[0] - a.px;
    el.scrollTop = PAD + a.fy * natural[1] - a.py;
  }, [fit, natural]);

  const zoom = (at?: ReactMouseEvent<HTMLImageElement>) => {
    const el = stage.current;
    if (!zoomable || !el) return;
    if (fit) {
      const img = el.querySelector('img')!.getBoundingClientRect();
      const s = el.getBoundingClientRect();
      const x = at ? at.clientX : img.left + img.width / 2;
      const y = at ? at.clientY : img.top + img.height / 2;
      anchor.current = { fx: (x - img.left) / img.width, fy: (y - img.top) / img.height, px: x - s.left, py: y - s.top };
    }
    setFit(!fit);
  };

  return (
    <>
      <div ref={stage} className={`media-stage is-image${fit ? ' is-fit' : ''}${zoomable ? ' is-zoomable' : ''}`} tabIndex={-1}>
        <div
          className="media-compare-wrap"
          style={natural ? { width: Math.round(natural[0] * (fit ? scale : 1)), height: Math.round(natural[1] * (fit ? scale : 1)) } : undefined}
        >
          <img
            className={`media-image${natural ? '' : ' is-loading'}`}
            style={natural ? { width: '100%', height: '100%' } : undefined}
            src={mediaSrc(path, session)}
            alt={fileName(stat?.path ?? path)}
            draggable={false}
            onLoad={(e) => setNatural([e.currentTarget.naturalWidth, e.currentTarget.naturalHeight])}
            onError={() => onProblem({ kind: 'unsupported' })}
            onClick={(e) => !compare && zoom(e)}
          />
          {compare && beforeUrl && natural && (
            <>
              <img
                className="media-image is-before"
                style={{ width: '100%', height: '100%', clipPath: `inset(0 ${100 - split}% 0 0)` }}
                src={beforeUrl}
                alt={`${fileName(stat?.path ?? path)} (${t('Before edit')})`}
                draggable={false}
              />
              <SplitHandle
                split={split}
                onChange={setSplit}
                beforeLabel={t('Before edit')}
                afterLabel={t('Current file')}
                sliderLabel={t('Comparison split')}
              />
            </>
          )}
        </div>
      </div>
      <Foot facts={[natural && `${natural[0]} × ${natural[1]}`, stat && typeText(stat, t), stat && sizeText(stat.size), zoomable && fit && `${Math.round(scale * 100)}%`]}>
        {stat?.hasBefore && (
          <button
            type="button"
            className={`btn btn-quiet is-small${compare ? ' is-active' : ''}`}
            aria-pressed={compare}
            onClick={() => setCompare((v) => !v)}
          >
            {t('Compare before')}
          </button>
        )}
        {zoomable && (
          <button type="button" className="btn btn-quiet is-small" onClick={() => zoom()}>
            {t(fit ? 'Actual size' : 'Fit to panel')}
          </button>
        )}
      </Foot>
    </>
  );
}

/**
 * A video or a sound, played here from the server in the ranges the player asks for: never read whole, so an hour of
 * video starts as soon as a short one. Its own controls under it, in the page's hand; the keys as players have them
 * (Space, the arrows, M, F) while it has the focus. `srcOverride` plays it from bytes already here instead (PhonePlayer).
 */
function Player({ stat, session, onProblem, srcOverride }: { stat: MediaStat; session?: string; onProblem: (p: Problem) => void; srcOverride?: string }) {
  const t = useT();
  const video = stat.kind === 'video';
  const media = useRef<HTMLMediaElement | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const seek = useRef<HTMLInputElement>(null);
  const done = useRef<HTMLSpanElement>(null);
  const now = useRef<HTMLSpanElement>(null);
  const held = useRef(false);
  const shown = useRef(-1);
  // A recording that does not say how long it is (a browser's own recorder writes them so) says it on a seek to its
  // end, which reads only the end of the file; the player waits for that as it waits for the first bytes.
  const finding = useRef(false);
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(false);
  const [duration, setDuration] = useState(0);
  const [size, setSize] = useState<[number, number] | null>(null);
  const [ready, setReady] = useState(false);
  const [full, setFull] = useState(false);

  /** Where it is, drawn into the bar and the clock as it plays, without drawing the view again. */
  const paint = useCallback(() => {
    const m = media.current;
    if (!m || finding.current) return;
    const d = Number.isFinite(m.duration) ? m.duration : 0;
    const at = d ? Math.min(1, m.currentTime / d) : 0;
    if (!held.current && seek.current && d) seek.current.value = String(m.currentTime);
    // A step under a pixel of the bar is not drawn: an hour of video moves it that little in a second.
    if (Math.abs(at - shown.current) > 0.0005) {
      shown.current = at;
      done.current?.style.setProperty('--at', String(at));
    }
    const text = clock(m.currentTime * 1000);
    if (now.current && now.current.textContent !== text) now.current.textContent = text;
  }, []);

  useEffect(() => {
    if (!playing) return;
    let frame = requestAnimationFrame(function tick() {
      paint();
      frame = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(frame);
  }, [playing, paint]);

  useEffect(() => {
    const changed = () => setFull(!!box.current && document.fullscreenElement === box.current);
    document.addEventListener('fullscreenchange', changed);
    return () => document.removeEventListener('fullscreenchange', changed);
  }, []);

  const toggle = () => {
    const m = media.current;
    if (!m) return;
    if (m.paused || m.ended) void m.play().catch(() => {});
    else m.pause();
  };
  const jump = (to: number) => {
    const m = media.current;
    if (!m || !Number.isFinite(m.duration)) return;
    m.currentTime = Math.max(0, Math.min(m.duration, to));
    paint();
  };
  const mute = () => {
    if (media.current) media.current.muted = !media.current.muted;
  };
  const wide = () => {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    else void box.current?.requestFullscreen?.().catch(() => {});
  };

  const onKey = (e: ReactKeyboardEvent) => {
    const m = media.current;
    if (!m || !ready || e.altKey || e.ctrlKey || e.metaKey) return;
    const target = e.target as HTMLElement;
    // A button takes its own Space and Enter; the bar its own Home and End.
    if ((e.key === ' ' || e.key === 'Enter') && target.closest('button')) return;
    if (e.key === ' ' || e.key === 'k') toggle();
    else if (e.key === 'ArrowLeft') jump(m.currentTime - 5);
    else if (e.key === 'ArrowRight') jump(m.currentTime + 5);
    else if (e.key === 'Home') jump(0);
    else if (e.key === 'End') jump(m.duration);
    else if (e.key === 'm') mute();
    else if (e.key === 'f' && video) wide();
    else return;
    e.preventDefault();
    e.stopPropagation();
  };

  const attach = (el: HTMLMediaElement | null) => {
    media.current = el;
  };
  /** Ready to play from the start, its length known or, if the file never says it, unknown. */
  const settle = (m: HTMLMediaElement) => {
    finding.current = false;
    setDuration(Number.isFinite(m.duration) ? m.duration : 0);
    setReady(true);
    paint();
  };
  const events = {
    src: srcOverride ?? mediaSrc(stat.path, session),
    preload: 'metadata',
    onLoadedMetadata: (e: { currentTarget: HTMLMediaElement }) => {
      const m = e.currentTarget;
      if (m instanceof HTMLVideoElement && m.videoWidth) setSize([m.videoWidth, m.videoHeight]);
      if (m.duration === Infinity) {
        finding.current = true;
        m.currentTime = 1e101;
        return;
      }
      settle(m);
    },
    onDurationChange: (e: { currentTarget: HTMLMediaElement }) => {
      const m = e.currentTarget;
      if (!finding.current) return setDuration(Number.isFinite(m.duration) ? m.duration : 0);
      if (!Number.isFinite(m.duration)) return;
      m.currentTime = 0;
      settle(m);
    },
    onPlay: () => setPlaying(true),
    onPause: () => setPlaying(false),
    onEnded: () => {
      setPlaying(false);
      paint();
    },
    onVolumeChange: (e: { currentTarget: HTMLMediaElement }) => setMuted(e.currentTarget.muted),
    onSeeked: (e: { currentTarget: HTMLMediaElement }) => {
      if (!finding.current) return paint();
      // The seek to the end did not tell its length: it plays from the start, without a bar to seek on.
      e.currentTarget.currentTime = 0;
      settle(e.currentTarget);
    },
    onTimeUpdate: () => media.current?.paused && paint(),
    onError: (e: { currentTarget: HTMLMediaElement }) => {
      const error = e.currentTarget.error;
      if (!error || error.code === error.MEDIA_ERR_ABORTED) return;
      onProblem(error.code === error.MEDIA_ERR_NETWORK ? { kind: 'failed', detail: error.message || undefined } : { kind: 'unsupported' });
    },
  } as const;

  const controls = (
    <div className="media-controls">
      <button type="button" className="icon-btn is-small" aria-label={t(playing ? 'Pause' : 'Play')} data-tip={t(playing ? 'Pause' : 'Play')} data-keys="Space" disabled={!ready} onClick={toggle}>
        {playing ? <Pause size={16} aria-hidden /> : <Play size={16} aria-hidden />}
      </button>
      <span className="media-seek">
        <span className="media-seek-track" aria-hidden>
          <span className="media-seek-done" ref={done} />
        </span>
        <input
          ref={seek}
          type="range"
          min={0}
          max={duration || 1}
          step="any"
          defaultValue={0}
          aria-label={t('Position')}
          disabled={!ready || !duration}
          onPointerDown={() => {
            held.current = true;
            window.addEventListener('pointerup', () => ((held.current = false), paint()), { once: true });
          }}
          onInput={(e) => {
            const m = media.current;
            if (m) m.currentTime = Number(e.currentTarget.value);
            done.current?.style.setProperty('--at', String(duration ? Number(e.currentTarget.value) / duration : 0));
          }}
          // The arrows on the bar step as they do anywhere else in the player.
          onKeyDown={(e) => (e.key === 'ArrowLeft' || e.key === 'ArrowRight') && e.preventDefault()}
        />
      </span>
      <span className="media-time num">
        <span ref={now}>0:00</span>
        {duration > 0 && <span className="media-time-of"> / {clock(duration * 1000)}</span>}
      </span>
      <button type="button" className="icon-btn is-small" aria-label={t(muted ? 'Unmute' : 'Mute')} data-tip={t(muted ? 'Unmute' : 'Mute')} data-keys="M" disabled={!ready} onClick={mute}>
        {muted ? <SpeakerX size={16} aria-hidden /> : <SpeakerHigh size={16} aria-hidden />}
      </button>
      {video && (
        <button type="button" className="icon-btn is-small" aria-label={t(full ? 'Exit full screen' : 'Full screen')} data-tip={t(full ? 'Exit full screen' : 'Full screen')} data-keys="F" disabled={!ready} onClick={wide}>
          {full ? <CornersIn size={16} aria-hidden /> : <CornersOut size={16} aria-hidden />}
        </button>
      )}
    </div>
  );

  if (video) {
    return (
      <div ref={box} className={`media-player is-video${full ? ' is-full' : ''}`}>
        <div className="media-stage is-video" tabIndex={0} aria-label={fileName(stat.path)} onKeyDown={onKey}>
          <video ref={attach} {...events} className={`media-video${ready ? '' : ' is-waiting'}`} playsInline onClick={toggle} onDoubleClick={wide} />
          {!ready && <MediaWait />}
        </div>
        {controls}
        <Foot facts={[size && `${size[0]} × ${size[1]}`, typeText(stat, t), sizeText(stat.size)]} />
      </div>
    );
  }
  return (
    <div ref={box} className="media-player is-audio">
      <div className="media-stage is-audio" tabIndex={0} aria-label={fileName(stat.path)} onKeyDown={onKey}>
        <audio ref={attach} {...events} />
        <div className="media-audio">
          <FileMark kind="audio" ext={extensionOf(stat.path)} />
          {controls}
        </div>
      </div>
      <Foot facts={[typeText(stat, t), sizeText(stat.size)]} />
    </div>
  );
}

/**
 * A video or a sound on a phone. The phone reaches the computer only through its sealed channel, which carries whole
 * answers and no ranges a player could stream: the file comes whole (PHONE_LIMIT at most, the view says so past it),
 * and plays from the bytes here, kept while the view is open and let go with it.
 */
function PhonePlayer({ stat, session, onProblem }: { stat: MediaStat; session?: string; onProblem: (p: Problem) => void }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    const stop = new AbortController();
    let made: string | null = null;
    setUrl(null);
    mediaBytes(stat.path, session, stop.signal).then(
      (bytes) => {
        if (stop.signal.aborted) return;
        made = URL.createObjectURL(new Blob([bytes], { type: stat.type || (stat.kind === 'video' ? 'video/mp4' : 'audio/mpeg') }));
        setUrl(made);
      },
      (e) => !stop.signal.aborted && onProblem(problemOf(e)),
    );
    return () => {
      stop.abort();
      if (made) URL.revokeObjectURL(made);
    };
  }, [stat.path, stat.type, stat.kind, session, onProblem]);
  if (!url)
    return (
      <div className="media-stage is-wait">
        <MediaWait />
      </div>
    );
  return <Player stat={stat} session={session} onProblem={onProblem} srcOverride={url} />;
}

/** How far a PDF's pages can be zoomed, as parts of their size at 100%. */
const ZOOMS = [0.5, 0.67, 0.8, 1, 1.25, 1.5, 2, 3];

/**
 * A PDF, read whole and drawn a page at a time as its pages come into view, as wide as the panel unless zoomed; pages
 * scrolled far away give their pixels back. The engine reads in a worker (lib/pdf.ts).
 */
function PdfStage({ stat, session, onProblem }: { stat: MediaStat; session?: string; onProblem: (p: Problem) => void }) {
  const t = useT();
  const stage = useRef<HTMLDivElement>(null);
  const [doc, setDoc] = useState<{ pdf: PDFDocumentProxy; sizes: [number, number][] } | null>(null);
  const [width, setWidth] = useState(0);
  const [zoom, setZoom] = useState<number | null>(null);
  const [page, setPage] = useState(1);

  useEffect(() => {
    const stop = new AbortController();
    let close: (() => void) | null = null;
    (async () => {
      try {
        const bytes = await mediaBytes(stat.path, session, stop.signal);
        const opened = await openPdf(bytes);
        close = opened.close;
        if (stop.signal.aborted) return close();
        const { pdf } = opened;
        const sizes = await Promise.all(
          Array.from({ length: pdf.numPages }, (_, i) =>
            pdf.getPage(i + 1).then((p) => {
              const v = p.getViewport({ scale: 1 });
              return [v.width, v.height] as [number, number];
            }),
          ),
        );
        if (!stop.signal.aborted) setDoc({ pdf, sizes });
      } catch (e) {
        if (!stop.signal.aborted) onProblem(e instanceof ApiError ? problemOf(e) : { kind: pdfError(e) });
      }
    })();
    return () => {
      stop.abort();
      close?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a PDF is its path and session.
  }, [stat.path, session]);

  useLayoutEffect(() => {
    const el = stage.current;
    if (!el) return;
    const watch = new ResizeObserver(() => setWidth(el.clientWidth));
    watch.observe(el);
    return () => watch.disconnect();
  }, [doc]);

  const widest = doc ? Math.max(...doc.sizes.map((s) => s[0])) : 1;
  const fit = width > 0 ? Math.max(0.1, (width - PAD * 2) / widest) : 1;
  const scale = zoom ?? fit;
  const scaleNow = useRef(scale);
  scaleNow.current = scale;

  // Zoomed, the page read stays where it was on the screen.
  const before = useRef<{ top: number; height: number } | null>(null);
  useLayoutEffect(() => {
    const el = stage.current;
    const b = before.current;
    if (!el || !b) return;
    before.current = null;
    el.scrollTop = (b.top / b.height) * el.scrollHeight;
  }, [zoom]);
  const zoomTo = (next: number | null) => {
    const el = stage.current;
    if (el) before.current = { top: el.scrollTop, height: el.scrollHeight };
    setZoom(next);
  };
  const step = (dir: 1 | -1) => {
    const at = dir > 0 ? ZOOMS.find((z) => z > scale + 0.001) : [...ZOOMS].reverse().find((z) => z < scale - 0.001);
    if (at) zoomTo(at);
  };

  // Pages drawn as they come near the view, again at a new size once the size settles, and let go far from it.
  const redraw = useRef<() => void>(() => {});
  useEffect(() => {
    const el = stage.current;
    if (!doc || !el) return;
    const drawn = new Map<number, { scale: number; task?: RenderTask }>();
    const near = new Set<number>();
    const draw = async (n: number) => {
      const holder = el.querySelector<HTMLElement>(`.pdf-page[data-page="${n}"]`);
      const want = scaleNow.current;
      const had = drawn.get(n);
      if (!holder || (had && had.scale === want)) return;
      had?.task?.cancel();
      const entry: { scale: number; task?: RenderTask } = { scale: want };
      drawn.set(n, entry);
      try {
        const page = await doc.pdf.getPage(n);
        if (drawn.get(n) !== entry) return;
        const ratio = Math.min(window.devicePixelRatio || 1, 2);
        // No side over 4096 pixels: past that a canvas costs more than it shows.
        const base = page.getViewport({ scale: want * ratio });
        const viewport = page.getViewport({ scale: want * ratio * Math.min(1, 4096 / Math.max(base.width, base.height)) });
        const canvas = document.createElement('canvas');
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        entry.task = page.render({ canvasContext: canvas.getContext('2d')!, canvas, viewport });
        await entry.task.promise;
        // Drawn off the page and put in whole, so a page drawn again at a new size never shows blank meanwhile.
        if (drawn.get(n) === entry && near.has(n)) holder.replaceChildren(canvas);
      } catch {
        /* drawn again later, or let go */
      }
    };
    const watch = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const holder = e.target as HTMLElement;
          const n = Number(holder.dataset.page);
          if (e.isIntersecting) {
            near.add(n);
            void draw(n);
          } else {
            near.delete(n);
            drawn.get(n)?.task?.cancel();
            drawn.delete(n);
            holder.replaceChildren();
          }
        }
      },
      { root: el, rootMargin: '100% 0px' },
    );
    for (const holder of el.querySelectorAll('.pdf-page')) watch.observe(holder);
    let timer = 0;
    redraw.current = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => near.forEach((n) => void draw(n)), 150);
    };
    return () => {
      watch.disconnect();
      window.clearTimeout(timer);
      for (const d of drawn.values()) d.task?.cancel();
    };
  }, [doc]);
  useEffect(() => redraw.current(), [scale]);

  // The page at the top third of the view, for the count under it.
  useEffect(() => {
    const el = stage.current;
    if (!el || !doc) return;
    let frame = 0;
    const read = () => {
      frame = 0;
      const line = el.scrollTop + el.clientHeight / 3;
      let n = 1;
      for (const holder of el.querySelectorAll<HTMLElement>('.pdf-page')) {
        if (holder.offsetTop > line) break;
        n = Number(holder.dataset.page);
      }
      setPage(n);
    };
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(read);
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      el.removeEventListener('scroll', onScroll);
      cancelAnimationFrame(frame);
    };
  }, [doc]);

  return (
    <>
      <div ref={stage} className="media-stage is-pdf" tabIndex={-1}>
        {!doc ? (
          <MediaWait />
        ) : (
          <div className="pdf-pages">
            {doc.sizes.map(([w, h], i) => (
              <div key={i} className="pdf-page" data-page={i + 1} style={{ width: Math.round(w * scale), height: Math.round(h * scale) }} />
            ))}
          </div>
        )}
      </div>
      <Foot facts={[typeText(stat, t), sizeText(stat.size), doc && `${page} / ${doc.sizes.length}`]}>
        {doc && (
          <>
            <button type="button" className="icon-btn is-small" aria-label={t('Zoom out')} data-tip={t('Zoom out')} disabled={scale <= ZOOMS[0] + 0.001} onClick={() => step(-1)}>
              <MagnifyingGlassMinus size={16} />
            </button>
            <button type="button" className="btn btn-quiet is-small media-zoom num" data-tip={zoom === null ? undefined : t('Fit to panel')} disabled={zoom === null} onClick={() => zoomTo(null)}>
              {Math.round(scale * 100)}%
            </button>
            <button type="button" className="icon-btn is-small" aria-label={t('Zoom in')} data-tip={t('Zoom in')} disabled={scale >= ZOOMS[ZOOMS.length - 1] - 0.001} onClick={() => step(1)}>
              <MagnifyingGlassPlus size={16} />
            </button>
          </>
        )}
      </Foot>
    </>
  );
}

/**
 * A file an answer named that is no text, in the same sheet as a file's lines (FileView): a picture shown, a video or
 * a sound played, a PDF's pages drawn, and any other file described, with what it is and where. From here it opens
 * with the program the system has for it, shows in its folder or has its path copied, as the computer allows; nothing
 * opens by itself. Read under the phone's rule from every window (the server's /api/media): the session's folder, its
 * scratch folder and the paths the session named.
 */
export function MediaView({ doc, inline = false }: { doc: MediaDoc; inline?: boolean }) {
  const t = useT();
  const [stat, setStat] = useState<MediaStat | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  // A picture that did not load before its facts came: whether it is no picture the page shows, or not there at all,
  // is for the facts to say.
  const [broken, setBroken] = useState(false);
  const [tries, setTries] = useState(0);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setStat(null);
    setProblem(null);
    setBroken(false);
    let live = true;
    (tries ? mediaStat(doc.path, doc.session) : takeStat(doc.path, doc.session)).then(
      (s) => live && setStat(s),
      (e) => live && setProblem(problemOf(e)),
    );
    return () => {
      live = false;
    };
  }, [doc.id, doc.path, doc.session, tries]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      // In the panel only while the keys are in it: Escape in the composer or the conversation is theirs.
      if (e.key !== 'Escape' || (inline && !keyForDoc()) || document.fullscreenElement) return;
      e.preventDefault();
      e.stopPropagation();
      closeDoc(doc.id);
    };
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  }, [doc.id, inline]);

  // Just opened in the panel, it takes the keys: Space plays, the arrows scroll.
  useEffect(() => {
    if (stat && inline && takesKeys(doc.id)) root.current?.querySelector<HTMLElement>('.media-stage')?.focus({ preventScroll: true });
  }, [stat, doc.id, inline]);

  const close = () => closeDoc(doc.id);
  const shown = stat?.path ?? doc.path;
  const name = fileName(shown);
  // Its folder in the project, or in full when it is outside it.
  const folder = stat ? shownFolder(stat.path, stat.relative) : '';
  const HeadIcon = MEDIA_ICONS[stat?.kind ?? kindByName(doc.path)];
  // On a phone a picture, a video or a sound comes whole over the channel, up to what the computer sends it.
  const big = !!stat && (stat.kind === 'pdf' ? stat.size > WHOLE_LIMIT : remoteMode && (stat.kind === 'image' || stat.kind === 'video' || stat.kind === 'audio') && stat.size > PHONE_LIMIT);
  // On the computer a picture is shown as it comes, asked for as the view opened (openMedia): waiting for its facts
  // first held it back by their round trip. On a phone its size decides first whether it is sent at all.
  const pictureFirst = !remoteMode && kindByName(doc.path) === 'image';
  const shownProblem: Problem | null = problem ?? (broken && stat?.kind === 'image' ? { kind: 'unsupported' } : null);

  let body: ReactNode;
  // A description of the file, or a reason it is not shown, has the actions in words: the header then has none.
  let headActions = true;
  if (shownProblem) {
    body = <ProblemView problem={shownProblem} path={doc.path} stat={stat} onRetry={() => setTries((n) => n + 1)} />;
    headActions = !stat || shownProblem.kind === 'failed';
  }
  else if (!stat && !pictureFirst)
    body = (
      <div className="media-stage is-wait">
        <MediaWait />
      </div>
    );
  else if (big) {
    body = <ProblemView problem={{ kind: 'big' }} path={doc.path} stat={stat} onRetry={() => {}} />;
    headActions = false;
  }
  else if (!stat || stat.kind === 'image') body = <ImageStage path={doc.path} stat={stat} session={doc.session} onProblem={(p) => (stat ? setProblem(p) : setBroken(true))} />;
  else if (stat.kind === 'video' || stat.kind === 'audio')
    body = remoteMode ? <PhonePlayer stat={stat} session={doc.session} onProblem={setProblem} /> : <Player stat={stat} session={doc.session} onProblem={setProblem} />;
  else if (stat.kind === 'pdf') body = <PdfStage stat={stat} session={doc.session} onProblem={setProblem} />;
  else {
    body = <Facts stat={stat} note={factsNote(stat, t)} />;
    headActions = false;
  }

  const sheet = (
    <div ref={root} className={`file-view media-view${inline ? ' is-inline' : ''}`} role={inline ? 'region' : 'dialog'} aria-modal={inline ? undefined : true} aria-label={name}>
      {!inline && <DocTitle icon={HeadIcon} name={name} onClose={close} />}
      {/* What the file is (its size, its kind, a picture's pixels) is said under it, with the view's own controls. */}
      <DocBar folder={folder} path={stat?.path}>
        {stat && headActions && <FileActions stat={stat} />}
      </DocBar>
      {stat && stat.others > 0 && <p className="file-view-note">{fill(t('{n} other files end the same way; this is the one nearest the project root.'), stat.others)}</p>}
      {body}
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

/** What FileView shows for a file it cannot show as text (a folder, a file of bytes): the description, as here. */
export function FileFacts({ path, session }: { path: string; session?: string }) {
  const t = useT();
  const [stat, setStat] = useState<MediaStat | null>(null);
  const [failed, setFailed] = useState<Problem | null>(null);
  const [tries, setTries] = useState(0);
  useEffect(() => {
    setStat(null);
    setFailed(null);
    let live = true;
    mediaStat(path, session).then(
      (s) => live && setStat(s),
      (e) => live && setFailed(problemOf(e)),
    );
    return () => {
      live = false;
    };
  }, [path, session, tries]);
  if (failed) return <ProblemView problem={failed} path={path} stat={null} onRetry={() => setTries((n) => n + 1)} />;
  if (!stat)
    return (
      <div className="media-stage is-wait">
        <MediaWait />
      </div>
    );
  return <Facts stat={stat} note={factsNote(stat, t)} />;
}
