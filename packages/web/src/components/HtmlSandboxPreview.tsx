import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { api } from '../lib/api';
import { useT } from '../lib/i18n';
import { asPointed, POINTED, type Pointed } from '../lib/point';
import { ViewSwitch } from './file/DocBar';
import { fileName } from '../lib/fileRefs';
import { Crosshair } from './icons';

interface PreviewPayload {
  previewHtml: string;
  beforeHtml: string | null;
}

export function SplitHandle({
  split,
  onChange,
  beforeLabel,
  afterLabel,
  sliderLabel,
}: {
  split: number;
  onChange: (next: number) => void;
  beforeLabel: string;
  afterLabel: string;
  sliderLabel: string;
}) {
  const dragRef = useRef<HTMLElement | null>(null);

  const updateFromClientX = (el: HTMLElement, clientX: number) => {
    const parent = el.parentElement;
    if (!parent) return;
    const r = parent.getBoundingClientRect();
    if (r.width <= 0) return;
    const pct = Math.max(4, Math.min(96, Math.round(((clientX - r.left) / r.width) * 100)));
    onChange(pct);
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = e.currentTarget;
    updateFromClientX(e.currentTarget, e.clientX);
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    updateFromClientX(e.currentTarget, e.clientX);
  };

  const onPointerEnd = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    dragRef.current = null;
    try { e.currentTarget.releasePointerCapture(e.pointerId); } catch {}
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 10 : 4;
    if (e.key === 'ArrowLeft') onChange(Math.max(4, split - step));
    else if (e.key === 'ArrowRight') onChange(Math.min(96, split + step));
    else if (e.key === 'Home') onChange(10);
    else if (e.key === 'End') onChange(90);
    else return;
    e.preventDefault();
    e.stopPropagation();
  };

  return (
    <>
      <span className="split-tag is-before">{beforeLabel}</span>
      <span className="split-tag is-after">{afterLabel}</span>
      <div
        className="split-divider"
        role="slider"
        tabIndex={0}
        aria-label={sliderLabel}
        aria-valuemin={4}
        aria-valuemax={96}
        aria-valuenow={split}
        style={{ left: `${split}%` }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerEnd}
        onPointerCancel={onPointerEnd}
        onKeyDown={onKeyDown}
        onClick={(e) => e.stopPropagation()}
      >
        <span className="split-knob" aria-hidden="true" />
      </div>
    </>
  );
}

export function resolveSandboxPointMessage(
  e: Pick<MessageEvent, 'source' | 'data'>,
  expectedSource: MessageEventSource | null | undefined,
  wasAsked: boolean,
  filePath: string,
): { handled: boolean; pointed: Pointed | null } {
  if (!expectedSource || e.source !== expectedSource || e.data?.favilla !== 'point' || !wasAsked) {
    return { handled: false, pointed: null };
  }
  const picked = asPointed(e.data.picked);
  return { handled: true, pointed: picked ? { ...picked, page: filePath } : null };
}

export function HtmlSandboxPreview({ path, session, version }: { path: string; session?: string; version: string }) {
  const t = useT();
  const stageRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const asked = useRef(false);
  const [data, setData] = useState<PreviewPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [viewport, setViewport] = useState<'desktop' | 'phone'>('desktop');
  const [compare, setCompare] = useState(false);
  const [picking, setPicking] = useState(false);
  const [split, setSplit] = useState(50);
  const [stageW, setStageW] = useState(0);

  useEffect(() => {
    asked.current = false;
    setPicking(false);
  }, [path, session, version]);

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      const res = resolveSandboxPointMessage(e, frameRef.current?.contentWindow, asked.current, path);
      if (!res.handled) return;
      asked.current = false;
      setPicking(false);
      if (res.pointed) {
        window.dispatchEvent(new CustomEvent<Pointed>(POINTED, { detail: res.pointed }));
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [path]);

  const togglePick = () => {
    const on = !picking;
    if (on && compare) setCompare(false);
    asked.current = on;
    setPicking(on);
    frameRef.current?.contentWindow?.postMessage({ favilla: 'point', on }, '*');
    if (on) frameRef.current?.focus();
  };

  const toggleCompare = () => {
    setCompare((prev) => {
      const next = !prev;
      if (next && picking) {
        asked.current = false;
        setPicking(false);
        frameRef.current?.contentWindow?.postMessage({ favilla: 'point', on: false }, '*');
      }
      return next;
    });
  };

  useEffect(() => {
    let live = true;
    setError(null);
    const q = `/file?preview=1&path=${encodeURIComponent(path)}${session ? `&session=${encodeURIComponent(session)}` : ''}`;
    api<PreviewPayload>(q)
      .then((res) => {
        if (!live) return;
        setData(res);
        if (!res.beforeHtml) setCompare(false);
      })
      .catch((err) => {
        if (live) setError((err as Error)?.message ?? String(err));
      });
    return () => { live = false; };
  }, [path, session, version]);

  useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = () => setStageW(Math.max(0, el.clientWidth - 24));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const targetW = viewport === 'phone' ? 390 : 1280;
  const targetH = viewport === 'phone' ? 844 : 800;
  const scale = stageW > 0 ? Math.min(1, stageW / targetW) : 1;
  const shownW = Math.round(targetW * scale);
  const shownH = Math.round(targetH * scale);

  return (
    <div className="html-sandbox">
      <div className="html-sandbox-bar">
        <button
          type="button"
          className={`preview-point${picking ? ' is-on' : ''}`}
          aria-pressed={picking}
          disabled={!data || !!error}
          data-tip={t('Point at something on the page, then say what to change')}
          onClick={togglePick}
        >
          <Crosshair size={15} />
          <span>{t('Point')}</span>
        </button>
        <ViewSwitch
          value={viewport}
          label={t('Preview')}
          onChange={setViewport}
          options={[
            { value: 'desktop', label: t('Desktop 1280') },
            { value: 'phone', label: t('Phone 390') },
          ]}
        />
        {data?.beforeHtml && (
          <button
            type="button"
            className={`view-switch-btn is-toggle${compare ? ' is-on' : ''}`}
            aria-pressed={compare}
            onClick={toggleCompare}
          >
            {t('Compare before')}
          </button>
        )}
      </div>
      {picking && <p className="preview-hint">{t('Click the thing you mean on the page. Esc leaves.')}</p>}
      <div ref={stageRef} className="html-sandbox-stage">
        {error ? (
          <p className="file-view-empty">{error}</p>
        ) : !data ? (
          <p className="file-view-empty">…</p>
        ) : (
          <div className="html-sandbox-frame" style={{ width: shownW, height: shownH }}>
            <iframe
              ref={frameRef}
              className="html-sandbox-iframe"
              sandbox="allow-scripts"
              srcDoc={data.previewHtml}
              aria-label={fileName(path)}
              style={{ width: targetW, height: targetH, transform: `scale(${scale})` }}
            />
            {compare && data.beforeHtml && (
              <>
                <div className="html-sandbox-before" style={{ clipPath: `inset(0 ${100 - split}% 0 0)` }}>
                  <iframe
                    className="html-sandbox-iframe"
                    sandbox="allow-scripts"
                    srcDoc={data.beforeHtml}
                    aria-label={`${fileName(path)} (${t('Before edit')})`}
                    style={{ width: targetW, height: targetH, transform: `scale(${scale})` }}
                  />
                </div>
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
        )}
      </div>
    </div>
  );
}
