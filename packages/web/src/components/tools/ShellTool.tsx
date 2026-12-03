import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { ansiChunkToHtml, ansiToHtml, createAnsiState, liveTailLines, type AnsiState } from '../../lib/ansi';
import { fileName } from '../../lib/fileRefs';
import { cleanPath } from '../../lib/paths';
import { useStore } from '../../lib/store';
import { useFollow } from '../../lib/follow';
import { fill, useT } from '../../lib/i18n';
import { highlightCode } from '../../lib/markdown';
import { nameCommand, sameFolder, viewCommand } from '../../lib/steps';
import { failTail, rowLabel, termFault, termRows, type Joiner, type TermCommand, type TermRow, type TermState } from '../../lib/term-steps';
import type { ToolDisplay } from '../../lib/types';
import { Check, Circle, Stop, X } from '../icons';
import { CommandLabel } from '../CommandLabel';

export { CommandLabel };

type TerminalDisplay = Extract<ToolDisplay, { kind: 'terminal' }>;

/**
 * A command in full: where it runs, the command in shell colours, and a script it feeds in its own language. What it
 * is for is on the step's line above, so it is not said again here. Where it runs is the folder a leading cd goes to,
 * else the one the call named (`ran`) when that is not the session's.
 */
export function CommandBlock({ command, cwd, ran }: { command: string; cwd: string; ran?: string }) {
  const v = viewCommand(command, cwd);
  const sh = (text: string) => highlightCode(text, 'command.sh');
  const dir = v.dir ?? (ran && cwd && !sameFolder(ran, cwd) ? ran : undefined);
  const home = useStore((s) => s.info?.home ?? '');
  return (
    <div className="term-cmd mono">
      {dir && (
        <div className="term-about">
          <span className="term-dir">{cleanPath(dir, cwd, home, Infinity)}</span>
        </div>
      )}
      <div className="term-line">
        <span className="term-prompt">$</span>
        <code dangerouslySetInnerHTML={{ __html: sh(v.script ? v.script.before : v.rest) }} />
      </div>
      {v.script && (
        <>
          <pre className="term-script">
            <code dangerouslySetInnerHTML={{ __html: highlightCode(v.script.body, v.script.as) }} />
          </pre>
          <div className="term-line">
            <code dangerouslySetInnerHTML={{ __html: sh(v.script.after) }} />
          </div>
        </>
      )}
    </div>
  );
}

const MARKS: Record<TermState, typeof Check> = { ok: Check, answered: Check, failed: X, ended: Stop, 'not-run': Circle };

/** The last lines of a command start scrolled to their end, where the error is. One function, so it runs once. */
const atEnd = (el: HTMLElement | null) => {
  if (el) el.scrollTop = el.scrollHeight;
};

/** One command of several as written, a script it feeds in its own language, and what joins it to the next. */
function StepCode({ text, joiner }: { text: string; joiner?: Joiner }) {
  const v = viewCommand(text);
  const sh = (code: string) => ({ __html: highlightCode(code, 'command.sh') });
  // `;` sits on the command as it is written; && and & stand apart.
  const join = joiner && <span className="term-step-joiner">{joiner === ';' ? ';' : ` ${joiner}`}</span>;
  if (!v.script || v.dir) {
    return (
      <div className="term-step-code">
        <code dangerouslySetInnerHTML={sh(text)} />
        {join}
      </div>
    );
  }
  return (
    <div className="term-step-code">
      <code dangerouslySetInnerHTML={sh(v.script.before)} />
      <pre className="term-script">
        <code dangerouslySetInnerHTML={{ __html: highlightCode(v.script.body, v.script.as) }} />
      </pre>
      <code dangerouslySetInnerHTML={sh(v.script.after)} />
      {join}
    </div>
  );
}

/**
 * A run of several commands, each as written with how it went: a mark and its number, beside one that did not end
 * with 0 its code, and under the one that failed or that the shell ended in the last lines it wrote. Those that never
 * started say so. The run went wrong at `fault`, as its step line says.
 */
export function CommandSteps({ rows, fault }: { rows: TermRow[]; fault?: TermCommand }) {
  const t = useT();
  return (
    <div className="term-steps mono">
      {rows.map((r, i) => {
        if (r.kind === 'note') {
          return (
            <div key={i} className="term-step-note">
              {r.text}
            </div>
          );
        }
        const Mark = MARKS[r.state];
        const label = rowLabel(r, t);
        return (
          <div key={i} className={`term-step is-${r.state}${r === fault ? ' is-fault' : ''}`}>
            <span className="term-step-mark">
              <Mark size={12} weight="bold" />
            </span>
            <span className="term-step-n num">{r.n}</span>
            <StepCode text={r.text} joiner={r.joiner} />
            {label && <span className="term-step-state">{label}</span>}
            {r.tail && (
              <pre className="term-step-tail" ref={atEnd}>
                {r.tail}
              </pre>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** The last lines of a run that failed, under its folded step line: those of the command it went wrong at. */
export function FailTail({ d }: { d: TerminalDisplay }) {
  const lines = failTail(d, termRows(d));
  if (!lines.length) return null;
  return <pre className="step-tail is-failure">{lines.join('\n')}</pre>;
}

interface LiveChunk {
  el: HTMLSpanElement;
  raw: string;
}

/**
 * Streaming terminal pane that appends settled lines incrementally in O(delta) time instead of re-parsing and
 * replacing all 60 KB of DOM on every progress frame, preserving selection and inner scroll state.
 */
function LiveTerminal({ text }: { text: string }) {
  const ref = useRef<HTMLPreElement>(null);
  const tailRef = useRef<HTMLSpanElement>(null);
  const followingRef = useRef(true);
  const cacheRef = useRef<{ settledRaw: string; chunks: LiveChunk[]; ansi: AnsiState; tailHtml: string }>({
    settledRaw: '',
    chunks: [],
    ansi: createAnsiState(),
    tailHtml: '',
  });

  // Populate new output chunks before `useFollow`'s layout effect reads `pre.scrollHeight`.
  useLayoutEffect(() => {
    const pre = ref.current;
    const tailEl = tailRef.current;
    if (!pre || !tailEl) return;
    const cache = cacheRef.current;

    if (!text.startsWith(cache.settledRaw)) {
      const probeStart = Math.max(0, cache.settledRaw.length - 128);
      const probe = cache.settledRaw.slice(probeStart);
      const hit = probe.length >= 16 ? text.indexOf(probe) : -1;
      const trimmed = hit >= 0 && hit < probeStart ? probeStart - hit : 0;
      if (trimmed > 0 && text.startsWith(cache.settledRaw.slice(trimmed))) {
        const heightBefore = pre.scrollHeight;
        let removed = 0;
        while (cache.chunks.length && removed + cache.chunks[0].raw.length <= trimmed) {
          const old = cache.chunks.shift()!;
          removed += old.raw.length;
          old.el.remove();
        }
        if (removed < trimmed && cache.chunks.length) {
          const head = cache.chunks[0];
          head.raw = head.raw.slice(trimmed - removed);
          head.el.innerHTML = ansiToHtml(head.raw);
        }
        cache.settledRaw = cache.settledRaw.slice(trimmed);
        if (!followingRef.current && pre.scrollTop > 0) {
          const lost = heightBefore - pre.scrollHeight;
          if (lost > 0) pre.scrollTop = Math.max(0, pre.scrollTop - lost);
        }
      } else {
        for (const c of cache.chunks) c.el.remove();
        cache.chunks = [];
        cache.settledRaw = '';
        cache.ansi = createAnsiState();
        cache.tailHtml = '';
      }
    }

    const remainder = text.slice(cache.settledRaw.length);
    const nl = remainder.lastIndexOf('\n');
    let tailRaw = remainder;
    if (nl >= 0) {
      const fresh = remainder.slice(0, nl + 1);
      const span = document.createElement('span');
      span.innerHTML = ansiChunkToHtml(fresh, cache.ansi);
      pre.insertBefore(span, tailEl);
      cache.chunks.push({ el: span, raw: fresh });
      cache.settledRaw += fresh;
      tailRaw = remainder.slice(nl + 1);
    }
    const nextTailHtml = tailRaw ? ansiChunkToHtml(tailRaw, { ...cache.ansi }) : cache.chunks.length ? '' : ' ';
    if (nextTailHtml !== cache.tailHtml) {
      tailEl.innerHTML = nextTailHtml;
      cache.tailHtml = nextTailHtml;
    }
  }, [text]);

  const { following } = useFollow(() => ref.current, { enabled: true, live: true });
  followingRef.current = following;

  return (
    <pre ref={ref} className="plate terminal">
      <span ref={tailRef}> </span>
    </pre>
  );
}

export function Terminal({ text, follow }: { text: string; follow?: boolean }) {
  if (follow) return <LiveTerminal text={text} />;
  return <pre className="plate terminal" dangerouslySetInnerHTML={{ __html: ansiToHtml(text || ' ') }} />;
}

export function LiveTail({ text }: { text: string }) {
  const lines = liveTailLines(text, 3);
  if (!lines.length) return null;
  return <pre className="step-tail">{lines.join('\n')}</pre>;
}

export function ShellResultView({
  d,
  cwd,
  more,
}: {
  d: TerminalDisplay;
  cwd: string;
  more: ReactNode;
}) {
  const t = useT();
  const rows = termRows(d);
  return (
    <div className="plate terminal-plate">
      {rows ? <CommandSteps rows={rows} fault={termFault(rows)} /> : <CommandBlock command={d.command} cwd={cwd} ran={d.cwd} />}
      {d.clipped && <div className="term-note mono">{t('Showing the end of the output')}</div>}
      <Terminal text={d.output} />
      {more}
      {d.logPath && (
        <div className="term-note mono" data-ctx="file" data-path={d.logPath} data-tip-path={d.logPath}>
          {t('Full log')}: {fileName(d.logPath)}
        </div>
      )}
    </div>
  );
}

/**
 * The last lines the command at work has written, under its run's folded line: two of them, each cut to one row, in
 * the column of the steps' words. A press opens the run. The lines change as the command writes; nothing moves.
 */
export function ProcessTail({ lines, onOpen }: { lines: readonly string[]; onOpen?: () => void }) {
  return (
    <div className="process-tail mono" onClick={onOpen} aria-hidden>
      {lines.map((l, i) => (
        <div key={i} className="process-tail-line">
          {l}
        </div>
      ))}
    </div>
  );
}
