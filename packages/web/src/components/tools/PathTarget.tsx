import { Fragment } from 'react';
import type { useT } from '../../lib/i18n';
import { cleanPath, pathTip, placePath, shownCount, type PlacedPath } from '../../lib/paths';
import { useStore } from '../../lib/store';
import { searchTerms, stepFiles, titleFiles, type StepFile, type ToolKind } from '../../lib/steps';
import { PATH_KINDS } from './icons';

type Placed = StepFile & { at: PlacedPath };
type SearchTerms = NonNullable<ReturnType<typeof searchTerms>>;

/** What a step's line names, placed for it: its files, or what a search looked for and the folder it looked in. */
export interface StepPlaces {
  files?: Placed[];
  /** Files the server's title counted without naming them. */
  more: number;
  look: SearchTerms | null;
  /** Where a search looked, when that is not the whole project. */
  where: PlacedPath | null;
  /** The whole path of each file or of that folder: for the top of the step's output. */
  whole: string[];
}

// A run of steps that opens draws each of its lines again, and a call's input is never changed in place, so the
// places of each input are worked out once.
const placesOf = new WeakMap<object, { kind: ToolKind; title: string; cwd: string; home?: string; asFile: boolean; got: StepPlaces }>();

/**
 * The places a step's line names: from the call's input, else from the server's title. `asFile` is a read that came
 * back as one file, whose lines are on the right already, so its line does not say them twice.
 */
export function stepPlaces(kind: ToolKind, input: Record<string, unknown> | undefined, title: string, cwd: string, home: string | undefined, asFile: boolean): StepPlaces {
  const had = input && placesOf.get(input);
  if (had && had.kind === kind && had.title === title && had.cwd === cwd && had.home === home && had.asFile === asFile) return had.got;
  const got = place(kind, input, title, cwd, home, asFile);
  if (input) placesOf.set(input, { kind, title, cwd, home, asFile, got });
  return got;
}

function place(kind: ToolKind, input: Record<string, unknown> | undefined, title: string, cwd: string, home: string | undefined, asFile: boolean): StepPlaces {
  const own = stepFiles(kind, input);
  const named = own.length ? { files: own, more: 0 } : PATH_KINDS.includes(kind) ? titleFiles(kind, title) : null;
  if (named?.files.length) {
    const given = asFile && named.files.length === 1 ? [{ ...named.files[0], range: '' }] : named.files;
    const files = given.map((f) => ({ ...f, at: placePath(f.path, cwd, home) }));
    return { files, more: named.more, look: null, where: null, whole: files.map((f) => f.at.full) };
  }
  const look = searchTerms(kind, input);
  const at = look?.path ? placePath(look.path, cwd, home) : null;
  // A search of the whole project says nothing more by naming it.
  const where = at && at.full !== placePath('.', cwd, home).full ? at : null;
  return { more: 0, look, where, whole: where ? [where.full] : [] };
}

/**
 * A file's own target for the right-click menu, and its cleaned path on hover only when the line does not already say
 * it whole (its folder cut short, or left out). `shownDir`: the folder the line shows beside it, if any.
 */
const fileTarget = (at: PlacedPath, shownDir = '') => {
  const tip = pathTip(at, shownDir);
  // A line that shows it whole still gets it on hover when a narrow window cuts the line short.
  return { 'data-ctx': 'file', 'data-path': at.full, ...(tip ? { 'data-tip': tip } : at.clean ? { 'data-tip-cut': at.clean } : {}) };
};

const range = (f: Placed) => f.range && <span className="path-range">{f.range}</span>;

/**
 * The files of a read, a write, an edit or a patch on the step's line: the names first, two or three of them and the
 * count of the rest, then the folder they are in when they share one, faint and short. Each name opens its own file.
 *
 * A run of steps opens a line like this for each, so it is drawn in place, not as a component of its own, and the
 * common one, a single file, is two elements and plain text: the line is the file's target, and a short line cuts its
 * text from the end, the folder first. Several files are one run of text that a short line cuts from the end, beside
 * the count of the rest, which stays whole.
 */
export function pathTarget(files: readonly Placed[], more: number) {
  const dir = files.every((f) => f.at.parent === files[0].at.parent) ? files[0].at.dir : '';
  const folder = dir && <span className="path-dir"><span className="copy-sep"> </span>{dir}</span>;
  if (files.length === 1 && !more) {
    return (
      <span className="step-target step-path mono" {...fileTarget(files[0].at, dir)}>
        {files[0].at.name}
        {range(files[0])}
        {folder}
      </span>
    );
  }
  const shown = files.slice(0, shownCount(files.length));
  const rest = files.slice(shown.length);
  const extra = rest.length + more;
  return (
    <span className="step-target step-paths mono">
      <span className="path-names">
        {shown.map((f, i) => (
          <Fragment key={i}>
            {i > 0 && ', '}
            <span className="path" {...fileTarget(f.at, dir)}>
              {f.at.name}
              {range(f)}
            </span>
          </Fragment>
        ))}
        {extra > 0 && ','}
      </span>
      {extra > 0 && (
        <span className="path-more num" {...(rest.length ? { 'data-tip': rest.map((f) => f.at.clean).join('\n'), 'data-tip-lines': '' } : {})}>
          +{extra}
        </span>
      )}
      {folder}
    </span>
  );
}

/** A search on the step's line: what it looked for, then where, by the same rule as a file's place. */
export function searchTarget(look: SearchTerms, where: PlacedPath | null, t: ReturnType<typeof useT>) {
  const what = look.pattern ? `"${look.pattern}"` : look.query;
  return (
    <span className="step-target step-path mono">
      {what || look.glob}
      {what && look.glob && <span className="find-glob">{look.glob}</span>}
      {where && (
        <span className="path" {...fileTarget(where, where.dir)}>
          <span className="path-in">{t('in')}</span> {where.name}
        </span>
      )}
      {where?.dir && <span className="path-dir"><span className="copy-sep"> </span>{where.dir}</span>}
    </span>
  );
}

/**
 * A whole path, its folders faint before its name, as a person reads it (cleanPath, never cut short): from the
 * session's folder, scratch/… and worktree:… for an agent's own folders, ~ for the home folder. The element around it
 * keeps the real path for the right-click menu and Copy path.
 */
export function WholePath({ path }: { path: string }) {
  const cwd = useStore((s) => s.session?.meta.cwd ?? '');
  const home = useStore((s) => s.info?.home ?? '');
  const shown = cleanPath(path, cwd, home, Infinity);
  const cut = shown.lastIndexOf('/') + 1;
  return (
    <>
      {cut > 0 && <span className="whole-dir">{shown.slice(0, cut)}</span>}
      {shown.slice(cut)}
    </>
  );
}

/** The whole path of each file a step names, at the top of what it opens into, for reading and the right-click menu. */
export function FullPaths({ paths }: { paths: readonly string[] }) {
  return (
    <div className="step-fullpaths mono">
      {paths.map((p, i) => (
        <span key={i} className="step-fullpath" data-ctx="file" data-path={p}>
          <WholePath path={p} />
        </span>
      ))}
    </div>
  );
}
