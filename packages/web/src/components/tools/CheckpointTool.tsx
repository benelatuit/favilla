import { useState, type ReactNode } from 'react';
import { absolutePath } from '../../lib/desktop';
import { count, fill } from '../../lib/i18n';
import { plainTitle } from '../../lib/format';
import { userWords } from '../../lib/messages';
import { stepOutcome, toolKind } from '../../lib/steps';
import { getState, useStore, type State } from '../../lib/store';
import type { Message, ToolResultPart } from '../../lib/types';
import { undoneAt, undoPutBack } from '../../lib/undo';

type T = (key: string) => string;
type Restore = NonNullable<ToolResultPart['restore']>;
type Skipped = Restore['skipped'];

/**
 * Where a restore point sits in the conversation. A turn's own point has the turn's id, so the message the user started
 * it with names it, or its time when it began without one. The point a put-back keeps so it can be undone is named by
 * when that put-back ran. A put-back's result also says when its point was set (`pointAt`, which older results lack):
 * a point the model set itself is named by that time, and a turn's own by it when the turn's messages are not here.
 * A point found nowhere has nothing more than its id.
 */
export type PointRef = { kind: 'turn'; text: string; time: number } | { kind: 'undo'; time: number } | { kind: 'set'; time?: number };

export function pointRef(messages: readonly Message[] | undefined, point: string | undefined, at?: Restore['pointAt']): PointRef {
  if (!point) return { kind: 'set' };
  let first: Message | undefined;
  for (const m of messages ?? []) {
    if (m.turn !== point || m.replay) continue;
    if (m.origin === 'user') {
      const text = plainTitle(userWords(m).split('\n')[0]);
      if (text) return { kind: 'turn', text, time: m.time };
    }
    first ??= m;
  }
  if (first) return { kind: 'turn', text: '', time: first.time };
  for (const m of messages ?? []) {
    for (const p of m.parts) if (p.type === 'tool_result' && p.restore?.undoPoint === point) return { kind: 'undo', time: m.time };
  }
  // A turn's point that only ever saw files the model had written has no time of its own (0).
  if (!at || !(at.time > 0)) return { kind: 'set' };
  return at.turn === point ? { kind: 'turn', text: '', time: at.time } : { kind: 'set', time: at.time };
}

/** The messages of the session a row belongs to, read once as it draws: a point's turn is always earlier than the row. */
export function sessionMessages(sessionId: string | undefined): readonly Message[] | undefined {
  const s = getState().session;
  return s && (!sessionId || s.meta.id === sessionId) ? s.messages : undefined;
}

const clock = (time: number) => new Date(time).toTimeString().slice(0, 5);
/** A character that takes two letters' room: Hangul jamo and syllables, CJK, compatibility and full-width forms. */
const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/;
/** A letter of a script that writes words between spaces: a cut between two of them is inside a word. */
const WORD = /[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{N}]/u;

/**
 * A message cut to about 36 Latin letters' width, a CJK character counting as two, so a phrase fits on its row; a cut
 * inside a Latin word goes back to the space before it.
 */
function quoted(text: string): string {
  const chars = Array.from(text);
  let width = 0;
  for (let i = 0; i < chars.length; i++) {
    width += WIDE.test(chars[i]) ? 2 : 1;
    if (width <= 36) continue;
    let cut = chars.slice(0, i - 1).join('');
    const space = cut.lastIndexOf(' ');
    if (WORD.test(chars[i - 1]) && WORD.test(cut.slice(-1)) && space > 0 && cut.length - space < 14) cut = cut.slice(0, space);
    return `${cut.trimEnd()}…`;
  }
  return text;
}

/** The point a row acts on: "to before “Fix the login”" for a put-back, "before “Fix the login”" for a comparison. */
export function pointPhrase(ref: PointRef, t: T, put: boolean): string {
  if (ref.kind === 'turn' && ref.text) return fill(t(put ? 'to before “{n}”' : 'before “{n}”'), quoted(ref.text));
  if (ref.kind === 'turn') return fill(t(put ? 'to before {n}' : 'before {n}'), clock(ref.time));
  if (ref.kind === 'undo') return fill(t(put ? 'to before the put-back at {n}' : 'before the put-back at {n}'), clock(ref.time));
  if (ref.time !== undefined) return fill(t(put ? 'to the restore point set at {n}' : 'the restore point set at {n}'), clock(ref.time));
  return t(put ? 'to a restore point set earlier' : 'a restore point set earlier');
}

export interface CheckpointHead {
  verb: string;
  what: string;
  meta?: string;
  /** Whether the row opens: a put-back that named files, a comparison the server drew. Listing and setting stay one line. */
  body: boolean;
  copy: string;
}

/**
 * How a checkpoint call reads on its row. A put-back that changed no file never says it put anything back: it says
 * nothing was, and why (every file skipped, or every file already as it was at the point). A call that failed on a
 * point found nowhere in the conversation names no point: it may not exist, and the error line says why.
 */
export function checkpointHead(input: Record<string, unknown> | undefined, result: ToolResultPart | undefined, ref: PointRef, t: T): CheckpointHead {
  const action = typeof input?.action === 'string' ? input.action : '';
  const line = (verb: string, what = '', meta?: string, body = false, copy?: string): CheckpointHead => ({ verb, what, meta, body, copy: copy ?? `${verb} ${what}`.trim() });
  const named = (put: boolean) => (result && ref.kind === 'set' && stepOutcome({ result }) === 'failed' ? '' : pointPhrase(ref, t, put));
  if (action === 'list') return line(t('List restore points'));
  if (action === 'create') return line(t('Create a restore point'));
  if (action === 'diff') {
    const d = result?.display;
    const same = !result?.isError && d?.kind === 'diff' && d.files.length === 0;
    return line(t('Compare with'), named(false), same ? t('no difference') : undefined, d?.kind === 'diff' && d.files.length > 0);
  }
  if (action !== 'restore') return line(t('Restore point'));
  const r = result?.restore;
  const to = named(true);
  if (!r) return line(t('Put back'), to);
  const skipped = r.skipped.length ? fill(t('{n} skipped'), r.skipped.length) : undefined;
  const files = [...r.restored, ...r.skipped.map((s) => s.path)];
  if (!r.restored.length) return line(t('Nothing put back'), to, skipped ?? t('already the same'), files.length > 0, files.join('\n') || undefined);
  return line(count(t, r.restored.length, 'Put back {n} file', 'Put back {n} files'), to, skipped, true, files.join('\n'));
}

/** Why a file was left as it was, in plain words; a reason the engine has no word for stands as it came. */
export function skipReason(reason: string, t: T): string {
  const words: Record<string, string> = {
    another_writer: 'changed since by you or another session',
    unverified_writer: 'changed since by a command or another program, so it cannot be checked',
    interrupted: 'stopped before it was reached',
    no_change_recorded: 'no change to it was recorded since then',
    unsupported_file_type: 'not a plain file',
    point_version_unavailable: 'its version from then was not kept',
    original_unavailable: 'its version from then could not be read',
    too_large: 'larger than 20 MB',
    changed_during_restore: 'changed while it was being put back',
    unsafe_path: 'a link, Git data or a path outside the folder',
    nested_repository: 'inside another Git repository',
  };
  return words[reason] ? t(words[reason]) : reason;
}

/**
 * A put-back's files on the code ground: the ones put back, then the ones left as they were, each with why. `kept` is
 * what an undo of the put-back left as it was, each with why, and `foot` what goes under the files.
 */
export function RestoreView({ restore, cwd, t, kept, foot }: { restore: Restore; cwd: string; t: T; kept?: Skipped; foot?: ReactNode }) {
  const file = (rel: string, reason?: string) => (reason === 'unsafe_path' ? {} : { 'data-ctx': 'file', 'data-path': absolutePath(cwd, rel) });
  const stayed = new Map(kept?.map((s) => [s.path, s.reason]));
  return (
    <>
      <ul className="plate restore-files">
        {restore.restored.map((rel) => {
          const why = stayed.get(rel);
          return (
            <li key={`put ${rel}`} {...file(rel)}>
              <span className="restore-path">{rel}</span>
              {why !== undefined && <span className="restore-why">{fill(t('not undone: {n}'), skipReason(why, t))}</span>}
            </li>
          );
        })}
        {restore.skipped.map((s) => (
          <li key={`left ${s.path}`} className="is-left" {...file(s.path, s.reason)}>
            <span className="restore-path">{s.path}</span>
            <span className="restore-why">{skipReason(s.reason, t)}</span>
          </li>
        ))}
      </ul>
      {foot}
    </>
  );
}

/** The put-backs this window undid, while the page is open: when, and the files the undo left as they were. */
const undid = new Map<string, { at: number; kept: Skipped }>();

/** The open session's view as a row of `sessionId` sees it: undefined for a row of another session (a sub-agent's). */
const viewOf = (s: State, sessionId: string | undefined) => (s.session && (!sessionId || s.session.meta.id === sessionId) ? s.session : undefined);

/**
 * A put-back of the session open in this window, with its undo under the files: a link while the put-back can be undone
 * (asking first), and once it is, when that was. The link waits while a step runs and in plan mode, where core refuses
 * the undo, and a session another program writes or a sub-agent's put-back has none.
 */
export function RestoreResult({ restore, cwd, sessionId, t }: { restore: Restore; cwd: string; sessionId?: string; t: T }) {
  const point = restore.undoPoint;
  const id = useStore((s) => (viewOf(s, sessionId)?.following ? undefined : viewOf(s, sessionId)?.meta.id));
  const at = useStore((s) => undoneAt(viewOf(s, sessionId)?.messages, point));
  const plan = useStore((s) => viewOf(s, sessionId)?.meta.mode === 'plan');
  const running = useStore((s) => s.running.size > 0);
  const [mine, setMine] = useState(() => undid.get(point));
  const [asking, setAsking] = useState(false);
  // Core's note can come over the stream after the answer: what this window did holds until then.
  const when = at ?? mine?.at;
  let foot: ReactNode = null;
  if (when) foot = <div className="term-note">{fill(t('Undone at {n}'), clock(when))}</div>;
  else if (when === undefined && id && restore.restored.length) {
    const wait = plan ? t('Leave plan mode to undo it.') : running ? t('Wait for the running step to finish before undoing.') : undefined;
    const undo = async () => {
      setAsking(true);
      const done = await undoPutBack(id, point, t).finally(() => setAsking(false));
      if (!done) return;
      const record = { at: Date.now(), kept: done.skipped };
      undid.set(point, record);
      setMine(record);
    };
    foot = (
      <div className="term-note">
        <button type="button" className="link" disabled={asking || !!wait} data-tip={wait} onClick={() => void undo()}>
          {t('Undo this put-back')}
        </button>
      </div>
    );
  }
  return <RestoreView restore={restore} cwd={cwd} t={t} kept={when ? mine?.kept : undefined} foot={foot} />;
}

/** A put-back's words at the end of its row: that it was undone, once the user undid it, or what the row says. */
export function RestoreMeta({ restore, sessionId, meta, t }: { restore: Restore; sessionId?: string; meta?: string; t: T }) {
  const at = useStore((s) => undoneAt(viewOf(s, sessionId)?.messages, restore.undoPoint));
  const text = at ? t('undone') : meta;
  return text ? <span className="step-meta num">{text}</span> : null;
}

/**
 * The put-back an approval card is about: the running checkpoint call that asks, found among the latest messages. Its
 * input says the point and the files; the request's own text has them only as a line written for the model's log.
 */
export function pendingRestore(messages: readonly Message[] | undefined, running: ReadonlyMap<string, unknown>): Record<string, unknown> | undefined {
  if (!messages || !running.size) return undefined;
  for (let i = messages.length - 1; i >= Math.max(0, messages.length - 8); i--) {
    for (const p of messages[i].parts) {
      if (p.type === 'tool_call' && toolKind(p.name) === 'checkpoint' && p.input?.action === 'restore' && running.has(p.id)) return p.input;
    }
  }
  return undefined;
}

/** What a put-back waiting for its answer would do: to which point, and the files it names or every file changed since. */
export function RestoreAsk({ input, messages, t }: { input: Record<string, unknown>; messages: readonly Message[] | undefined; t: T }) {
  const paths = Array.isArray(input.paths) ? input.paths.filter((p): p is string => typeof p === 'string') : [];
  const ref = pointRef(messages, typeof input.point === 'string' ? input.point : undefined);
  return (
    <ul className="plate restore-files">
      <li className="restore-to">{pointPhrase(ref, t, true)}</li>
      {paths.length ? (
        paths.map((rel) => (
          <li key={rel}>
            <span className="restore-path">{rel}</span>
          </li>
        ))
      ) : (
        <li className="restore-all">{t('every file changed since then')}</li>
      )}
    </ul>
  );
}
