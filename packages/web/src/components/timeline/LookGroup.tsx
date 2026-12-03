import { memo } from 'react';
import { foldKey, isLookRowTool, useFoldOpen, type LookGroupRow, type StepRow, type ToolStep } from '../../lib/fold-state';
import { count, fill, useT } from '../../lib/i18n';
import { failuresLeft, stepOutcome } from '../../lib/steps';
import { PixelToolIcon, stepWhat } from '../tools/icons';
import { useSessionScope } from '../tools/SessionScope';
import { ToolEntry } from '../tools/ToolEntry';
import { LiveIcon } from '../tools/ToolMotion';
import { ToolRow } from '../tools/ToolRow';
import { Reveal } from '../ui/Reveal';
import { Thought, ThoughtRun } from './ThoughtBlock';

export function sameStepRow(a: StepRow, b: StepRow): boolean {
  if (a.kind !== b.kind || a.key !== b.key) return false;
  if (a.kind === 'run') {
    return b.kind === 'run' && a.keys.length === b.keys.length && a.keys.every((k, i) => k === b.keys[i] && a.texts[i] === b.texts[i]);
  }
  if (a.kind === 'reasoning') {
    return b.kind === 'reasoning' && a.text === b.text && a.live === b.live;
  }
  return (
    b.kind === 'tool' &&
    a.id === b.id &&
    a.draftKey === b.draftKey &&
    a.opaque === b.opaque &&
    a.name === b.name &&
    a.title === b.title &&
    a.input === b.input &&
    a.result === b.result &&
    a.live === b.live &&
    a.forming === b.forming
  );
}

export function drawStepRow(s: StepRow) {
  if (s.kind === 'run') return <ThoughtRun key={s.key} texts={s.texts} keys={s.keys} />;
  if (s.kind === 'reasoning') return <Thought key={s.key} id={s.key} text={s.text} live={s.live} />;
  return (
    <ToolEntry
      key={s.draftKey ?? s.key}
      callId={s.id}
      draftKey={s.draftKey}
      opaque={s.opaque}
      name={s.name}
      title={s.title}
      input={s.input}
      result={s.result}
      running={s.live}
      forming={s.forming}
    />
  );
}

export function drawStepRows(rows: readonly StepRow[]) {
  return rows.map(drawStepRow);
}

const shortWhat = (s: ToolStep) => {
  const w = stepWhat(s.name, s.title, s.input);
  return w.length > 28 ? `${w.slice(0, 27)}…` : w;
};

/** What failed and stayed failed, was denied, or was cancelled in a folded run of steps. */
export function FailedNote({ tools }: { tools: readonly ToolStep[] }) {
  const t = useT();
  const broke = failuresLeft(tools);
  if (broke.length) {
    const said = broke.length === 1 && shortWhat(broke[0]);
    return <span className="process-failed">{said ? fill(t('Failed: {n}'), said) : fill(t('{n} steps failed'), broke.length)}</span>;
  }
  const denied = tools.filter((s) => stepOutcome(s) === 'denied');
  if (denied.length) {
    return <span className="process-denied">{t('Denied')}</span>;
  }
  const cancelled = tools.filter((s) => stepOutcome(s) === 'cancelled');
  if (cancelled.length) {
    return <span className="process-cancelled">{t('Cancelled')}</span>;
  }
  return null;
}

/** What a run of strictly read-only steps looked at, as one line that opens to the steps. */
export const LookGroup = memo(
  function LookGroup({ row, fold }: { row: LookGroupRow; fold: boolean }) {
    const t = useT();
    const { sessionId } = useSessionScope();
    const [open, toggleOpen] = useFoldOpen(sessionId, foldKey.look(row), !fold, row.key);
    const tools = row.rows.filter(isLookRowTool);
    const working = tools.some((s) => !!s.live || s.forming !== undefined);
    // Folded, the line stands for its steps and looks while one of them runs; open, the steps move themselves.
    const newest = open ? undefined : tools.reduce<ToolStep | undefined>((a, s) => (s.live && (!a?.live || s.live.started >= a.live.started) ? s : a), undefined);
    const what = [...new Set(tools.map((s) => stepWhat(s.name, s.title, s.input)).filter(Boolean))];
    return (
      <div className={`look-run ${open ? 'is-open' : ''}`}>
        <div className={`step ${open ? 'is-open' : ''} ${working ? 'is-running' : ''}`}>
          <ToolRow
            className={`look-head ${open ? 'is-open' : ''}`}
            icon={<LiveIcon kind="look" live={!!newest?.live} since={newest?.live?.started} end="settle" still={<PixelToolIcon kind="look" size={16} />} />}
            verb={t(working ? 'Exploring' : 'Explored')}
            target={<span className="step-target">{what.join(' · ')}</span>}
            end={
              <span className="step-meta num">
                {count(t, tools.length, '{n} step', '{n} steps')}
                <FailedNote tools={tools} />
              </span>
            }
            open={open}
            onToggle={toggleOpen}
          />
        </div>
        {/* Opened, its steps lie on the rail the look stands on, in the same columns: no rail or indent of their own. */}
        <Reveal open={open}>{() => <div className="look-steps">{drawStepRows(row.rows)}</div>}</Reveal>
      </div>
    );
  },
  (a, b) =>
    a.fold === b.fold &&
    a.row.anchorKey === b.row.anchorKey &&
    a.row.rows.length === b.row.rows.length &&
    a.row.rows.every((r, i) => sameStepRow(r, b.row.rows[i])),
);
