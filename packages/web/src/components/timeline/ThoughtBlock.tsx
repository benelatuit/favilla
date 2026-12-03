import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { foldKey, useFoldOpen } from '../../lib/fold-state';
import { fill, useT } from '../../lib/i18n';
import { Lightbulb } from '../icons';
import { ToolRow } from '../tools/ToolRow';
import { useSessionScope } from '../tools/SessionScope';
import { Markdown } from './MarkdownView';

/**
 * A thought's one-line title: its bold lead when it has one, else its text, without Markdown's marks. Only marks go:
 * the underscores and stars inside a name (MONTH_DAYS, a*b) and everything inside a code span are kept as written.
 */
export function thoughtTitle(text: string): string {
  const source = /^\s*\*\*(.+?)\*\*/.exec(text)?.[1] ?? text;
  const flat = stripInlineMarks(source).replace(/\s+/g, ' ').trim();
  return flat.length > 140 ? `${flat.slice(0, 140)}…` : flat;
}

/** Strips Markdown inline marks while keeping code span text and identifier underscores/stars intact. */
function stripInlineMarks(source: string): string {
  let plain = '';
  let at = 0;
  for (const span of source.matchAll(/(`+)(?!`)([\s\S]*?[^`])\1(?!`)/g)) {
    plain += plainOf(source.slice(at, span.index)) + span[2].trim();
    at = span.index + span[0].length;
  }
  return plain + plainOf(source.slice(at));
}

/** Markdown text outside code spans with its marks taken out: emphasis pairs, heading and quote marks, stray backticks. */
function plainOf(text: string): string {
  return text
    .replace(/^[ \t]*(?:#{1,6}|>+)[ \t]*/gm, '')
    .replace(/(^|[^\p{L}\p{N}*])(\*{1,3})(?=\S)(.+?)(?<=\S)\2(?![\p{L}\p{N}*])/gu, '$1$3')
    .replace(/(^|[^\p{L}\p{N}_])(_{1,3})(?=\S)(.+?)(?<=\S)\2(?![\p{L}\p{N}_])/gu, '$1$3')
    .replace(/\*\*+/g, '')
    .replace(/`+/g, '');
}

/**
 * Active headline for a streaming thought: uses the latest `**Bold Heading**` section when present, or falls
 * back to the latest non-empty paragraph/sentence so models without bold headings never freeze on sentence 1.
 * `phase` changes only when the thought advances to a new heading or paragraph, preventing per-token flicker.
 */
export function liveThoughtHeadline(text: string): { title: string; phase: string } {
  const sections = text.split(/\n\n(?=\*\*)/);
  const lastSection = sections[sections.length - 1] ?? text;
  const boldMatch = /^\s*\*\*(.+?)\*\*/.exec(lastSection);
  if (boldMatch) {
    const title = thoughtTitle(lastSection);
    return { title, phase: `h:${sections.length}:${title.slice(0, 18)}` };
  }
  const paras = text
    .split(/\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const lastPara = paras[paras.length - 1] ?? text;
  let focus = lastPara;
  if (focus.length > 140) {
    const sentences = focus.split(/(?<=[。！？.!?])(?:\s+|$)/).filter((s) => s.trim());
    if (sentences.length > 1) focus = sentences[sentences.length - 1].trim();
  }
  const title = thoughtTitle(focus);
  return { title, phase: `p:${paras.length}:${title.slice(0, 14)}` };
}

/** Plain, line-broken tail of a streaming thought for the smooth-scrolling CoT preview viewport. */
export function thoughtStreamText(text: string, maxChars = 1400): string {
  let slice = text;
  if (slice.length > maxChars) {
    const start = slice.length - maxChars;
    const nl = slice.indexOf('\n', start);
    slice = nl !== -1 && nl < slice.length - 40 ? slice.slice(nl + 1) : slice.slice(start);
  }
  return slice
    .split(/\r?\n/)
    .map((line) => stripInlineMarks(line).replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

/** Single-line thought headline that glides smoothly when the reasoning phase changes without flickering per token. */
export const ThoughtHeadline = memo(function ThoughtHeadline({ text, live }: { text: string; live?: boolean }) {
  if (!live) return <>{thoughtTitle(text)}</>;
  const { title, phase } = liveThoughtHeadline(text);
  if (!title) return null;
  return (
    <span className="thought-headline">
      <span key={phase} className="thought-headline-in">
        {title}
      </span>
    </span>
  );
});

/**
 * Calm, smoothly eased 3-line live CoT preview viewport shown beneath a collapsed running thought or folded
 * thinking ProcessLine. Uses a frame-rate-independent exponential ease so new lines glide rather than snap.
 */
export const ThoughtStream = memo(function ThoughtStream({ text, onOpen }: { text: string; onOpen?: () => void }) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const posRef = useRef(0);
  const targetRef = useRef(0);
  const rafRef = useRef(0);
  const lastTimeRef = useRef(0);
  const initializedRef = useRef(false);
  const [overflowing, setOverflowing] = useState(false);

  const body = thoughtStreamText(text);
  const { title } = liveThoughtHeadline(text);
  const hasBody = !!body && (body.includes('\n') || (body !== title && body.length > 18));

  useLayoutEffect(() => {
    const el = viewportRef.current;
    if (!el || !hasBody) return;
    const target = Math.max(0, el.scrollHeight - el.clientHeight);
    targetRef.current = target;
    setOverflowing(target > 2);

    const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reduced || !initializedRef.current) {
      initializedRef.current = true;
      posRef.current = target;
      el.scrollTop = target;
      return;
    }

    if (target <= 0.5) {
      posRef.current = 0;
      el.scrollTop = 0;
      return;
    }

    // Clamp runaway lag if a huge chunk arrives all at once so the glide still finishes crisply.
    if (target - posRef.current > 240) posRef.current = target - 240;

    if (rafRef.current) return;
    lastTimeRef.current = performance.now();
    const tick = (now: number) => {
      const node = viewportRef.current;
      if (!node) {
        rafRef.current = 0;
        return;
      }
      const dt = Math.min(50, Math.max(4, now - lastTimeRef.current)) / 1000;
      lastTimeRef.current = now;
      const goal = targetRef.current;
      const alpha = 1 - Math.exp(-dt * 10);
      posRef.current += (goal - posRef.current) * alpha;
      if (Math.abs(goal - posRef.current) < 0.45) {
        posRef.current = goal;
        node.scrollTop = goal;
        rafRef.current = 0;
        return;
      }
      node.scrollTop = posRef.current;
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
  }, [body, hasBody]);

  useEffect(() => {
    const el = viewportRef.current;
    if (!el || !hasBody || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      const target = Math.max(0, el.scrollHeight - el.clientHeight);
      targetRef.current = target;
      setOverflowing(target > 2);
      if (!rafRef.current) {
        posRef.current = target;
        el.scrollTop = target;
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [hasBody]);

  useEffect(() => {
    return () => {
      if (rafRef.current) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      }
    };
  }, []);

  if (!hasBody) return null;
  return (
    <div
      ref={viewportRef}
      className={`thought-stream ${overflowing ? 'is-overflow' : ''}`}
      onClick={onOpen}
      role={onOpen ? 'button' : undefined}
      tabIndex={onOpen ? 0 : undefined}
      onKeyDown={
        onOpen
          ? (e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onOpen();
              }
            }
          : undefined
      }
      aria-live="off"
    >
      <div className="thought-stream-inner">{body}</div>
    </div>
  );
});

export const Thought = memo(function Thought({ id, text, live }: { id: string; text: string; live?: boolean }) {
  const t = useT();
  const { sessionId } = useSessionScope();
  const [open, toggleOpen] = useFoldOpen(sessionId, foldKey.thought(id), false);
  const title = live ? liveThoughtHeadline(text).title : thoughtTitle(text);
  if (!title) return null;
  return (
    <div className={`step thought ${open ? 'is-open' : ''} ${live ? 'is-running' : ''}`} data-find={id}>
      <ToolRow
        icon={<Lightbulb size={16} />}
        verb={t('Thinking')}
        target={
          // Opened, the whole thought is below: its title is not a second match.
          <span className="step-target is-thought" {...(open ? { 'data-find-skip': true } : {})}>
            <ThoughtHeadline text={text} live={live && !open} />
          </span>
        }
        open={open}
        onToggle={toggleOpen}
      />
      {live && !open && <ThoughtStream text={text} onOpen={toggleOpen} />}
      {open && (
        <div className="step-body">
          <Markdown text={text} className="thought-text" />
        </div>
      )}
    </div>
  );
});

/** Several thoughts in a row read as one: the latest one's title and how many there were, each one a click away. */
export const ThoughtRun = memo(
  function ThoughtRun({ texts, keys }: { texts: string[]; keys: string[] }) {
    const t = useT();
    const { sessionId } = useSessionScope();
    const [open, , setOpen] = useFoldOpen(sessionId, keys[0] ? foldKey.thoughtRun(keys[0]) : undefined, false);
    const titles = texts.map((x) => thoughtTitle(x)).filter(Boolean);
    if (!titles.length) return null;
    if (open) {
      return (
        <div className="thought-run is-open">
          {texts.map((x, i) => (
            <Thought key={keys[i]} id={keys[i]} text={x} />
          ))}
          <button type="button" className="thought-run-fold" onClick={() => setOpen(false)}>
            {t('Fold')}
          </button>
        </div>
      );
    }
    return (
      <div className="step thought">
        <ToolRow
          icon={<Lightbulb size={16} />}
          verb={t('Thinking')}
          target={<span className="step-target is-thought">{titles[titles.length - 1]}</span>}
          end={<span className="step-meta num">{fill(t('{n} thoughts'), titles.length)}</span>}
          open={false}
          onToggle={() => setOpen(true)}
        />
      </div>
    );
  },
  (a, b) => a.keys.length === b.keys.length && a.keys.every((k, i) => k === b.keys[i] && a.texts[i] === b.texts[i]),
);
